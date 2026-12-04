import { Controller, Get, ServiceUnavailableException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { AiChannel } from '../modules/channel/channel.entity';
import { Key } from '../modules/key/key.entity';

@Controller('api')
export class HealthController {
  constructor(
    @InjectRepository(Key) private readonly keys: Repository<Key>,
    @InjectRepository(AiChannel) private readonly channels: Repository<AiChannel>,
  ) {}

  @Get('health')
  async check(): Promise<{ status: 'ok' }> {
    try {
      // Use the application's entity mappings and database role, without reading customer rows.
      await Promise.all([
        this.keys.createQueryBuilder('k').where('1 = 0').getRawMany(),
        this.channels.createQueryBuilder('c').where('1 = 0').getRawMany(),
      ]);
      return { status: 'ok' };
    } catch {
      throw new ServiceUnavailableException('Database unavailable');
    }
  }
}
