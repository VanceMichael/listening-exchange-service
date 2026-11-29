// 排期服务入口：默认 127.0.0.1:8080，PORT 可改；PARTNER_BASE 指向本地对端演练服务。
import { pathToFileURL } from 'node:url';
import { seedService } from './seed.mjs';
import { createApp } from './server.mjs';

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT ?? 8080);
  const service = await seedService();
  const server = createApp(service);
  server.listen(port, '127.0.0.1', () => {
    console.log(`排期服务已监听 http://127.0.0.1:${server.address().port}（展期 ${service.fairId}）`);
  });
}
