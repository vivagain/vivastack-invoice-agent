import { describe, expect, test } from 'vitest';
import { ConfigError } from '../../src/config/env.ts';
import { loadReceiverConfig } from '../../src/config/receiver-env.ts';
import { validEnv } from '../helpers.ts';

const env = {
  APP_ENV: validEnv.APP_ENV,
  GCP_PROJECT_ID: validEnv.GCP_PROJECT_ID,
  GCP_REGION: validEnv.GCP_REGION,
  CLOUD_TASKS_QUEUE: validEnv.CLOUD_TASKS_QUEUE,
  TASKS_INVOKER_SA_EMAIL: 'vivastack-invoice-dev-intake@vivastack-invoice-dev-000001.iam.gserviceaccount.com',
  SERVICE_URL: validEnv.SERVICE_URL,
  ALLOWED_CHANNEL_ID: validEnv.ALLOWED_CHANNEL_ID,
  SLACK_SIGNING_SECRET: validEnv.SLACK_SIGNING_SECRET
};

describe('loadReceiverConfig', () => {
  test('needs no secret other than the signing secret', () => {
    expect(loadReceiverConfig(env)).toEqual({
      appEnv: 'dev',
      port: 8080,
      version: 'unknown',
      gcpProjectId: env.GCP_PROJECT_ID,
      gcpRegion: env.GCP_REGION,
      cloudTasksQueue: env.CLOUD_TASKS_QUEUE,
      tasksInvokerSaEmail: env.TASKS_INVOKER_SA_EMAIL,
      serviceUrl: env.SERVICE_URL,
      allowedChannelId: env.ALLOWED_CHANNEL_ID,
      slackSigningSecret: env.SLACK_SIGNING_SECRET
    });
  });

  test.each([undefined, '', 'bad queue'])('rejects the queue name %j', value => {
    expect(() => loadReceiverConfig({ ...env, CLOUD_TASKS_QUEUE: value })).toThrow(/CLOUD_TASKS_QUEUE/);
  });

  test.each(['short-secret', '123456789012345', 'abcd efgh ijkl mnop'])('rejects the signing secret %j', value => {
    expect(() => loadReceiverConfig({ ...env, SLACK_SIGNING_SECRET: value })).toThrow(/SLACK_SIGNING_SECRET/);
  });

  test('trims outer whitespace of the signing secret', () => {
    const config = loadReceiverConfig({ ...env, SLACK_SIGNING_SECRET: '  test-secret-0000\n' });
    expect(config.slackSigningSecret).toBe('test-secret-0000');
  });

  test.each(Object.keys(env))('refuses to start without %s', name => {
    const { [name]: _removed, ...rest } = env as Record<string, string>;
    expect(() => loadReceiverConfig(rest)).toThrow(ConfigError);
  });

  test('refuses the caller account of the app, which may call every internal route', () => {
    expect(() => loadReceiverConfig({ ...env, TASKS_INVOKER_SA_EMAIL: validEnv.TASKS_INVOKER_SA_EMAIL })).toThrow(
      /TASKS_INVOKER_SA_EMAIL/
    );
  });

  test('accepts prod only with the project and the caller account of prod', () => {
    const project = 'vivastack-invoice-prod-000001';
    const prod = { ...env, APP_ENV: 'prod', GCP_PROJECT_ID: project };
    expect(() => loadReceiverConfig(prod)).toThrow(/TASKS_INVOKER_SA_EMAIL/);
    const account = `vivastack-invoice-prod-intake@${project}.iam.gserviceaccount.com`;
    expect(loadReceiverConfig({ ...prod, TASKS_INVOKER_SA_EMAIL: account }).appEnv).toBe('prod');
  });
});
