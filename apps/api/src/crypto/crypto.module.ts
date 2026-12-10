import { Module } from '@nestjs/common';
import { CRYPTO_MASTER_KEY, CryptoService } from './crypto.service';

/**
 * CryptoModule — owns AES-256-GCM encryption and the master key.
 * Only this module reads `MASTER_KEY` (from the environment).
 */
@Module({
  providers: [
    {
      provide: CRYPTO_MASTER_KEY,
      useFactory: (): string | undefined => process.env.MASTER_KEY,
    },
    CryptoService,
  ],
  exports: [CryptoService],
})
export class CryptoModule {}
