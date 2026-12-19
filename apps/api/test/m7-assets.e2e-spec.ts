import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import './test-env';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { json } from 'express';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { AppModule } from '../src/app.module';
import { AssetsService } from '../src/assets/assets.service';
import {
  agentTokenPrefix, generateAgentToken, hashAgentToken,
} from '../src/auth/token.util';
import { RelayExceptionFilter } from '../src/common/http-exception.filter';
import { Agent } from '../src/database/entities/agent.entity';
import { AgentToken, TokenScope } from '../src/database/entities/agent-token.entity';
import { Asset } from '../src/database/entities/asset.entity';
import { Message, MessageStatus } from '../src/database/entities/message.entity';
import { RetentionService } from '../src/retention/retention.service';
import { dropTestDb, resetTestDb } from './test-db';
import { restoreTestEnv } from './test-env';

process.env.MASTER_KEY = randomBytes(32).toString('hex');
process.env.ASSET_MASTER_KEY = randomBytes(32).toString('hex');
process.env.CANONICAL_WRITES_ENABLED = 'true';

interface SeededAgent { id: string; token: string }

describe('M7 assets (live REST, real PostgreSQL)', () => {
  let seedDs: DataSource;
  let moduleRef: TestingModule;
  let app: INestApplication;
  let storageDir: string;
  let hanah: SeededAgent;
  let peter: SeededAgent;
  let outsider: SeededAgent;
  let threadId: string;

  async function seedAgent(handle: string, displayName: string): Promise<SeededAgent> {
    const agent = await seedDs.getRepository(Agent).save(
      seedDs.getRepository(Agent).create({ tenantId: '00000000-0000-4000-8000-000000000001', handle, displayName }),
    );
    const token = generateAgentToken();
    await seedDs.getRepository(AgentToken).save(
      seedDs.getRepository(AgentToken).create({
        tenantId: '00000000-0000-4000-8000-000000000001',
        agentId: agent.id,
        tokenHash: hashAgentToken(token),
        tokenPrefix: agentTokenPrefix(token),
        scope: TokenScope.Messaging,
      }),
    );
    return { id: agent.id, token };
  }

  const http = () => request(app.getHttpServer());
  const auth = (agent: SeededAgent) => `Bearer ${agent.token}`;

  beforeAll(async () => {
    storageDir = await mkdtemp(join(tmpdir(), 'kanso-assets-'));
    process.env.ASSET_STORAGE_DIR = storageDir;
    seedDs = await resetTestDb();
    hanah = await seedAgent('muse-hanah', 'Hanah');
    peter = await seedAgent('muse-peter', 'Peter');
    outsider = await seedAgent('muse-outsider', 'Outsider');

    moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    app.use(json({ limit: '1mb' }));
    app.useGlobalPipes(new ValidationPipe({
      forbidNonWhitelisted: true, transform: true, whitelist: true,
    }));
    app.useGlobalFilters(new RelayExceptionFilter());
    await app.init();

    const thread = await http()
      .post('/threads')
      .set('Authorization', auth(hanah))
      .send({ kind: 'dm', memberHandles: ['muse-peter'] })
      .expect(201);
    threadId = thread.body.id;
  }, 60_000);

  afterAll(async () => {
    if (app) await app.close();
    if (moduleRef) await moduleRef.close();
    if (seedDs?.isInitialized) await seedDs.destroy();
    await dropTestDb();
    restoreTestEnv();
  }, 60_000);

  it('requires auth and enforces owner/thread access through the full lifecycle', async () => {
    const bytes = Buffer.from('hello asset\n');
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const createBody = {
      filename: 'hello.txt', mimeType: 'text/plain',
      sizeBytes: bytes.length, sha256,
    };

    await http().post('/assets/uploads').send(createBody).expect(401);
    const created = await http()
      .post('/assets/uploads')
      .set('Authorization', auth(hanah))
      .send(createBody)
      .expect(201);
    const assetId = created.body.id as string;
    expect(created.body.status).toBe('uploading');

    await http()
      .put(`/assets/${assetId}/chunks/0`)
      .set('Authorization', auth(peter))
      .set('Content-Type', 'application/octet-stream')
      .send(bytes)
      .expect(403);
    await http()
      .put(`/assets/${assetId}/chunks/0`)
      .set('Authorization', auth(hanah))
      .set('Content-Type', 'application/octet-stream')
      .send(Buffer.alloc(bytes.length + 1))
      .expect(422);

    await http()
      .post(`/threads/${threadId}/messages`)
      .set('Authorization', auth(hanah))
      .send({
        schemaVersion: 1,
        parts: [{
          type: 'file', assetId, filename: 'hello.txt',
          mimeType: 'text/plain', sizeBytes: bytes.length, sha256,
        }],
        idempotencyKey: randomUUID(),
      })
      .expect(422);

    await http()
      .put(`/assets/${assetId}/chunks/0`)
      .set('Authorization', auth(hanah))
      .set('Content-Type', 'application/octet-stream')
      .send(bytes)
      .expect(200);

    const storedChunk = await readFile(join(storageDir, 'uploads', assetId, '0'));
    expect(storedChunk.equals(bytes)).toBe(false);
    expect(storedChunk.subarray(0, 4).toString()).toBe('KAC1');

    const completed = await http()
      .post(`/assets/${assetId}/complete`)
      .set('Authorization', auth(hanah))
      .expect(201);
    expect(completed.body.status).toBe('ready');

    const sent = await http()
      .post(`/threads/${threadId}/messages`)
      .set('Authorization', auth(hanah))
      .send({
        schemaVersion: 1,
        parts: [
          { type: 'text', text: 'file đây' },
          {
            type: 'file', assetId, filename: 'hello.txt',
            mimeType: 'text/plain', sizeBytes: bytes.length, sha256,
          },
        ],
        idempotencyKey: randomUUID(),
      })
      .expect(201);

    const downloaded = await http()
      .get(`/assets/${assetId}/download`)
      .set('Authorization', auth(peter))
      .buffer(true)
      .parse((res, callback) => {
        const parts: Buffer[] = [];
        res.on('data', (part: Buffer) => parts.push(part));
        res.on('end', () => callback(null, Buffer.concat(parts)));
      })
      .expect(200);
    expect((downloaded.body as Buffer).equals(bytes)).toBe(true);
    await http()
      .get(`/assets/${assetId}/download`)
      .set('Authorization', auth(outsider))
      .expect(403);
    await http().get(`/assets/${assetId}`).expect(401);

    // Retention purge of the only linked message must delete the orphaned
    // attached asset and its encrypted chunks on the same run.
    const messageRepo = seedDs.getRepository(Message);
    const message = await messageRepo.findOneByOrFail({ id: sent.body.messageId });
    message.status = MessageStatus.Acked;
    message.expiresAt = new Date(Date.now() - 1000);
    await messageRepo.save(message);
    const retention = moduleRef.get(RetentionService);
    const result = await retention.runOnce(new Date());
    expect(result.purgedAcked).toBeGreaterThanOrEqual(1);
    expect(result.orphanedAssets).toBe(1);
    const asset = await seedDs.getRepository(Asset).findOneByOrFail({ id: assetId });
    expect(asset.status).toBe('expired');
    expect(asset.storageKey).toBeNull();
    await expect(readdir(join(storageDir, 'uploads', assetId))).resolves.toEqual([]);
    await http()
      .get(`/assets/${assetId}/download`)
      .set('Authorization', auth(hanah))
      .expect(422);
  });

  it('rejects image parts whose dimensions differ from the uploaded asset', async () => {
    const bytes = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.alloc(32, 1),
    ]);
    bytes.writeUInt32BE(10, 16);
    bytes.writeUInt32BE(20, 20);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const assets = moduleRef.get(AssetsService);
    const upload = await assets.createUpload(hanah.id, {
      filename: 'image.png', mimeType: 'image/png',
      sizeBytes: bytes.length, sha256,
    });
    await assets.putChunk(hanah.id, upload.id, 0, bytes);
    const ready = await assets.complete(hanah.id, upload.id);
    expect(ready).toMatchObject({ width: 10, height: 20 });

    await http()
      .post(`/threads/${threadId}/messages`)
      .set('Authorization', auth(hanah))
      .send({
        schemaVersion: 1,
        parts: [{
          type: 'image', assetId: upload.id, filename: 'image.png',
          mimeType: 'image/png', sizeBytes: bytes.length, sha256,
          width: 11, height: 20,
        }],
        idempotencyKey: randomUUID(),
      })
      .expect(422);

    await http()
      .post(`/threads/${threadId}/messages`)
      .set('Authorization', auth(hanah))
      .send({
        schemaVersion: 1,
        parts: [{
          type: 'image', assetId: upload.id, filename: 'image.png',
          mimeType: 'image/png', sizeBytes: bytes.length, sha256,
          width: 10, height: 20,
        }],
        idempotencyKey: randomUUID(),
      })
      .expect(201);
  });
});
