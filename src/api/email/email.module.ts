import { Module } from '@nestjs/common';

import { InfraModule } from '../../infra/infra.module.js';
import { EmailSender } from './email-sender.js';
import { PostboxClient } from './postbox-client.js';

// Письма ставятся в очередь функциями из email-outbox.ts внутри транзакций
// сервисов; модуль только отправляет очередь
@Module({
  imports: [InfraModule],
  providers: [PostboxClient, EmailSender],
})
export class EmailModule {}
