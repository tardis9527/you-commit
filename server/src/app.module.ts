import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { join } from 'path';
import { KeyModule } from './modules/key/key.module';
import { GenerateModule } from './modules/generate/generate.module';
import { ChannelModule } from './modules/channel/channel.module';
import { databaseOptions } from './database/config';
import { HealthController } from './database/health.controller';
import { Key } from './modules/key/key.entity';
import { AiChannel } from './modules/channel/channel.entity';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      ignoreEnvFile: process.env.NODE_ENV === 'production',
      envFilePath: join(__dirname, '..', '..', '.env'),
    }),
    TypeOrmModule.forRootAsync({
      useFactory: () => ({ ...databaseOptions(process.env), autoLoadEntities: true }),
    }),
    TypeOrmModule.forFeature([Key, AiChannel]),
    KeyModule,
    GenerateModule,
    ChannelModule,
  ],
  controllers: [HealthController],
})
export class AppModule {}
