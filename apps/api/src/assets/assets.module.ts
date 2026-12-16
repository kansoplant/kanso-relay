import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { AssetCryptoService } from './asset-crypto.service';
import { ASSET_STORAGE, LocalAssetStorage } from './asset-storage';
import { AssetsController } from './assets.controller';
import { AssetsService } from './assets.service';
import { ViewerAssetsAccess } from './viewer-assets-access.service';

@Module({
  imports: [AuthModule],
  controllers: [AssetsController],
  providers: [
    AssetsService,
    ViewerAssetsAccess,
    AssetCryptoService,
    { provide: ASSET_STORAGE, useClass: LocalAssetStorage },
  ],
  exports: [AssetsService, ViewerAssetsAccess],
})
export class AssetsModule {}
