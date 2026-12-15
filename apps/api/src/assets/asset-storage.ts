import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readFile, rename, rm, stat } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export interface AssetStorageAdapter {
  putStream(key: string, bytes: AsyncIterable<Buffer>): Promise<void>;
  /** Atomically promote a provisional object to its final key. */
  promote(provisionalKey: string, finalKey: string): Promise<void>;
  get(key: string): Promise<Buffer>;
  stream(key: string): Readable;
  stat(key: string): Promise<{ sizeBytes: number } | null>;
  delete(key: string): Promise<void>;
}

export const ASSET_STORAGE = 'ASSET_STORAGE';

@Injectable()
export class LocalAssetStorage implements AssetStorageAdapter {
  private readonly root = resolve(process.env.ASSET_STORAGE_DIR ?? '.local/assets');

  private pathFor(key: string): string {
    if (!/^[a-z0-9/_-]+$/i.test(key) || key.includes('..')) throw new Error('invalid storage key');
    const path = resolve(join(this.root, key));
    if (!path.startsWith(`${this.root}${sep}`)) throw new Error('invalid storage key');
    return path;
  }

  /**
   * Stream to a same-directory temporary file and rename only after the
   * producer completes. An oversized/aborted upload therefore cannot replace
   * a previously stored chunk with a partial object.
   */
  async putStream(key: string, bytes: AsyncIterable<Buffer>): Promise<void> {
    const path = this.pathFor(key);
    await mkdir(dirname(path), { recursive: true });
    const temporary = `${path}.tmp-${randomUUID()}`;
    try {
      await pipeline(
        Readable.from(bytes),
        createWriteStream(temporary, { flags: 'wx', mode: 0o600 }),
      );
      await rename(temporary, path);
    } catch (error) {
      await rm(temporary, { force: true });
      throw error;
    }
  }

  async promote(provisionalKey: string, finalKey: string): Promise<void> {
    const finalPath = this.pathFor(finalKey);
    await mkdir(dirname(finalPath), { recursive: true });
    await rename(this.pathFor(provisionalKey), finalPath);
  }

  get(key: string): Promise<Buffer> {
    return readFile(this.pathFor(key));
  }

  stream(key: string): Readable {
    return createReadStream(this.pathFor(key));
  }

  async stat(key: string): Promise<{ sizeBytes: number } | null> {
    try {
      const info = await stat(this.pathFor(key));
      return { sizeBytes: info.size };
    } catch {
      return null;
    }
  }

  async delete(key: string): Promise<void> {
    await rm(this.pathFor(key), { force: true });
  }
}
