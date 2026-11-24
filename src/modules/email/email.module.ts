import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createEmailService } from './email.factory.js';
import { EmailService } from './email.service.js';

@Module({
  providers: [
    {
      provide: EmailService,
      useFactory: createEmailService,
      inject: [ConfigService],
    },
  ],
  exports: [EmailService],
})
export class EmailModule {}
