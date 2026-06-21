import { buildApp } from './app';

/** Production entrypoint: build the app and start listening. */
const app = buildApp();

app
  .listen({ port: Number(process.env.PORT) || 3000, host: '0.0.0.0' })
  .then((address) => {
    app.log.info(`listening on ${address}`);
  })
  .catch((err: unknown) => {
    // eslint-disable-next-line no-console
    console.error('server: failed to start', err);
    process.exit(1);
  });
