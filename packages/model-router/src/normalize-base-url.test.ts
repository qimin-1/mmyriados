import { describe, expect, it } from 'vitest';
import { normalizeEndpointBaseUrl } from './normalize-base-url.js';

/**
 * The normaliser sits on the boundary between "what the provider's docs say" and
 * "what the request builder needs". Every case here is a URL shape an owner has
 * plausibly pasted.
 */
describe('normalizeEndpointBaseUrl', () => {
  it('strips /chat/completions, the most commonly pasted suffix', () => {
    expect(normalizeEndpointBaseUrl('https://api.example.com/v1/chat/completions')).toBe(
      'https://api.example.com/v1',
    );
  });

  it('strips /embeddings, /models and /responses', () => {
    expect(normalizeEndpointBaseUrl('https://api.x.com/v1/embeddings')).toBe(
      'https://api.x.com/v1',
    );
    expect(normalizeEndpointBaseUrl('https://api.x.com/v1/models')).toBe(
      'https://api.x.com/v1',
    );
    expect(normalizeEndpointBaseUrl('https://api.x.com/v1/responses')).toBe(
      'https://api.x.com/v1',
    );
  });

  it('is case-insensitive about the suffix', () => {
    expect(normalizeEndpointBaseUrl('https://api.x.com/v1/Chat/Completions')).toBe(
      'https://api.x.com/v1',
    );
  });

  it('trims whitespace and trailing slashes', () => {
    expect(normalizeEndpointBaseUrl('  https://api.x.com/v1/  ')).toBe('https://api.x.com/v1');
    expect(normalizeEndpointBaseUrl('https://api.x.com/v1/chat/completions/')).toBe(
      'https://api.x.com/v1',
    );
  });

  it('leaves a clean base URL untouched', () => {
    expect(normalizeEndpointBaseUrl('https://api.openai.com/v1')).toBe(
      'https://api.openai.com/v1',
    );
    expect(normalizeEndpointBaseUrl('https://api.deepseek.com')).toBe('https://api.deepseek.com');
  });

  it('preserves non-standard path prefixes', () => {
    expect(
      normalizeEndpointBaseUrl('https://gw.corp.cn/openai/v1/chat/completions'),
    ).toBe('https://gw.corp.cn/openai/v1');
  });

  it('strips twice when a row was saved with two suffixes', () => {
    // Not a shape anyone types, but old rows went through two bad writes.
    expect(normalizeEndpointBaseUrl('https://x.cn/v1/models/chat/completions')).toBe(
      'https://x.cn/v1',
    );
  });

  it('returns an empty string unchanged', () => {
    expect(normalizeEndpointBaseUrl('')).toBe('');
    expect(normalizeEndpointBaseUrl('   ')).toBe('');
  });

  it('does not mistake a path segment for a suffix', () => {
    // `/v1/models-catalog` must survive: only exact `/models` is a suffix.
    expect(normalizeEndpointBaseUrl('https://x.cn/v1/models-catalog')).toBe(
      'https://x.cn/v1/models-catalog',
    );
  });
});
