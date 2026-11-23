import test from 'node:test';
import assert from 'node:assert/strict';
import { parseBrowserInfo } from '../../src/lib/browser-info.js';

const CHROME_158 = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.8127.37 Safari/537.36';

test('parses Google Chrome from a Windows UA', () => {
  assert.deepEqual(parseBrowserInfo(CHROME_158), { browser_name: 'Google Chrome', browser_version: '158.0.8127.37' });
});

test('parses Chromium-based browsers before Chrome', () => {
  const edge = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36 Edg/158.0.0.0';
  assert.equal(parseBrowserInfo(edge).browser_name, 'Microsoft Edge');
  assert.equal(parseBrowserInfo(edge).browser_version, '158.0.0.0');

  const brave = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36 Brave/158.1.2.3';
  assert.equal(parseBrowserInfo(brave).browser_name, 'Brave');
  assert.equal(parseBrowserInfo(brave).browser_version, '158.1.2.3');

  const opera = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36 OPR/120.0.0.0';
  assert.equal(parseBrowserInfo(opera).browser_name, 'Opera');
});

test('uses userAgentData brands when provided', () => {
  const userAgentData = {
    brands: [
      { brand: 'Not?A_Brand', version: '99' },
      { brand: 'Chromium', version: '158' },
      { brand: 'Google Chrome', version: '158' },
    ],
    uaFullVersion: '158.0.8127.37',
  };
  assert.deepEqual(parseBrowserInfo(CHROME_158, userAgentData), {
    browser_name: 'Google Chrome',
    browser_version: '158.0.8127.37',
  });
});

test('falls back safely for unknown user agents', () => {
  assert.deepEqual(parseBrowserInfo('', null), { browser_name: 'Chrome', browser_version: '' });
  assert.deepEqual(parseBrowserInfo(undefined, undefined), { browser_name: 'Chrome', browser_version: '' });
  const firefox = 'Mozilla/5.0 (Windows NT 10.0; rv:140.0) Gecko/20100101 Firefox/140.0';
  assert.deepEqual(parseBrowserInfo(firefox), { browser_name: 'Firefox', browser_version: '140.0' });
});
