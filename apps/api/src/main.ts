import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { ValidationPipe } from '@nestjs/common';
import { json } from 'express';
import { AppModule } from './app.module';
import { RelayExceptionFilter } from './common/http-exception.filter';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create<NestExpressApplication>(AppModule);

  // Do not advertise the framework (finding 4.7b). The security-headers
  // middleware also strips it, for apps that never run main.ts.
  app.disable('x-powered-by');

  // JSON body limit 1 MB: the default Express limit (100 kB) is below
  // the 256 KiB maximum message text, so valid messages would be
  // rejected by the parser (413) instead of validated (422). Bodies
  // over 1 MB are still rejected by the parser and mapped to 422 by
  // `toRelayError`.
  app.use(json({ limit: '1mb' }));

  // Global validation: reject unknown fields, strip them, transform payloads.
  app.useGlobalPipes(
    new ValidationPipe({
      forbidNonWhitelisted: true,
      transform: true,
      whitelist: true,
    }),
  );

  // Global error shape (rest.md §3): every error becomes
  // `{ error: { code, message, details? } }` — no stack trace, token,
  // or message content. MCP parse errors become JSON-RPC -32700.
  app.useGlobalFilters(new RelayExceptionFilter());

  // CORS: allowlist from env CORS_ORIGINS (comma-separated). Default in dev:
  // the Vite dev server origin only. Never use `origin: true` in production.
  const corsOrigins = (process.env.CORS_ORIGINS ?? 'http://localhost:5173')
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);
  app.enableCors({ credentials: true, origin: corsOrigins });

  const port = Number(process.env.PORT ?? 3000);
  await app.listen(port);
  console.log(`KANSO Relay API listening on port ${port}`);
}

void bootstrap();
