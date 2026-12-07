import { describe, expect, it } from 'vitest';
import { looksLikeOtp } from './otp-bridge.js';

describe('looksLikeOtp', () => {
  it('extracts a code from a Chinese verification SMS', () => {
    expect(looksLikeOtp('【某平台】您的验证码是 384921，5 分钟内有效')).toBe('384921');
  });

  it('extracts a code from an English OTP message', () => {
    expect(looksLikeOtp('Your verification code is 7781. Do not share it.')).toBe('7781');
  });

  it('handles a passcode phrasin', () => {
    expect(looksLikeOtp('passcode: 901244')).toBe('901244');
  });

  it('ignores a plain amount without a code keyword', () => {
    expect(looksLikeOtp('您尾号1234的账户支出 500 元')).toBeNull();
  });

  it('ignores a tracking number without a code keyword', () => {
    expect(looksLikeOtp('快递单号 998877665544 已发出')).toBeNull();
  });

  it('returns null when a keyword appears but no digit run exists', () => {
    expect(looksLikeOtp('请查收验证码短信')).toBeNull();
  });

  it('does not treat a 3-digit number as a code', () => {
    expect(looksLikeOtp('验证码 123')).toBeNull();
  });

  it('does not treat a 9+ digit run as a code', () => {
    expect(looksLikeOtp('验证码 1234567890')).toBeNull();
  });
});
