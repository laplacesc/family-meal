import type { ObjectStorage } from '../../src/providers/cos';
import type {
  ContentChecker,
  ContentScene,
  SubscribeMessage,
  SubscribeSender,
  WechatAuth,
} from '../../src/providers/wechat';
import { WechatError } from '../../src/providers/wechat';

/** `code` maps to openid `openid-<code>`; codes listed in `invalid` fail like WeChat errcode 40029. */
export class FakeWechatAuth implements WechatAuth {
  readonly invalid = new Set<string>();

  code2Session(code: string): Promise<{ openid: string }> {
    if (this.invalid.has(code)) {
      return Promise.reject(new WechatError('code2Session', 'errcode 40029', false, 40029));
    }
    return Promise.resolve({ openid: `openid-${code}` });
  }
}

/**
 * Text containing any `blockedWords` entry is rejected; `unavailable = true` makes every call throw
 * (WeChat unreachable). Images are recorded in `images` with generated trace ids.
 */
export class FakeContentChecker implements ContentChecker {
  readonly blockedWords = new Set<string>(['违规']);
  unavailable = false;
  readonly texts: { openid: string; scene: ContentScene; text: string }[] = [];
  readonly images: { openid: string; url: string; scene: ContentScene; traceId: string }[] = [];

  checkText(openid: string, scene: ContentScene, text: string): Promise<boolean> {
    if (this.unavailable) return Promise.reject(new WechatError('msg_sec_check', 'unavailable', true));
    this.texts.push({ openid, scene, text });
    return Promise.resolve(![...this.blockedWords].some((word) => text.includes(word)));
  }

  submitImage(openid: string, url: string, scene: ContentScene): Promise<string> {
    if (this.unavailable) return Promise.reject(new WechatError('media_check_async', 'unavailable', true));
    const traceId = `trace-${this.images.length + 1}`;
    this.images.push({ openid, url, scene, traceId });
    return Promise.resolve(traceId);
  }
}

export class FakeObjectStorage implements ObjectStorage {
  createUpload(key: string, contentType: string): { url: string; fields: Record<string, string> } {
    return { url: 'https://fake-bucket.cos.test', fields: { key, 'Content-Type': contentType } };
  }

  readonly deleted: string[] = [];

  signedGet(key: string): string {
    return `https://fake-bucket.cos.test/${key}?signed=1`;
  }

  delete(key: string): Promise<void> {
    this.deleted.push(key);
    return Promise.resolve();
  }
}

/** Openids in `refused` have no grant; `failNext` throws that many retryable errors first. */
export class FakeSubscribeSender implements SubscribeSender {
  readonly sent: SubscribeMessage[] = [];
  readonly refused = new Set<string>();
  failNext = 0;

  send(input: SubscribeMessage): Promise<'sent' | 'refused'> {
    if (this.failNext > 0) {
      this.failNext -= 1;
      return Promise.reject(new WechatError('subscribe_send', 'system busy', true, -1));
    }
    if (this.refused.has(input.openid)) return Promise.resolve('refused');
    this.sent.push(input);
    return Promise.resolve('sent');
  }
}

export function fakeProviders() {
  return {
    auth: new FakeWechatAuth(),
    checker: new FakeContentChecker(),
    storage: new FakeObjectStorage(),
    sender: new FakeSubscribeSender(),
  };
}
