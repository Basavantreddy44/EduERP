import { clientIp, CLIENT_IP_HEADER, PROXY_KEY_HEADER } from '../src/common/client-ip';

const SECRET = 's'.repeat(40);

describe('Visitor IP behind the Vercel proxy', () => {
  it('uses the passed IP when the shared secret matches', () => {
    expect(clientIp({ [PROXY_KEY_HEADER]: SECRET, [CLIENT_IP_HEADER]: '49.36.10.20' }, '76.76.21.1', SECRET)).toBe('49.36.10.20');
  });

  it('ignores the passed IP when the secret is wrong or missing', () => {
    expect(clientIp({ [PROXY_KEY_HEADER]: 'x'.repeat(40), [CLIENT_IP_HEADER]: '1.2.3.4' }, '76.76.21.1', SECRET)).toBe('76.76.21.1');
    expect(clientIp({ [CLIENT_IP_HEADER]: '1.2.3.4' }, '76.76.21.1', SECRET)).toBe('76.76.21.1');
  });

  it('ignores the headers when the API has no secret configured', () => {
    expect(clientIp({ [PROXY_KEY_HEADER]: SECRET, [CLIENT_IP_HEADER]: '1.2.3.4' }, '10.0.0.5', undefined)).toBe('10.0.0.5');
  });

  it('refuses a value that is not an IP address', () => {
    expect(clientIp({ [PROXY_KEY_HEADER]: SECRET, [CLIENT_IP_HEADER]: 'evil, 1.2.3.4' }, '10.0.0.5', SECRET)).toBe('10.0.0.5');
  });

  it('returns null when nothing is known', () => {
    expect(clientIp({}, undefined, undefined)).toBeNull();
  });
});
