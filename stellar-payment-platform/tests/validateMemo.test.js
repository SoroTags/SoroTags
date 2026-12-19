// Mock the Stellar SDK to prevent Jest ESM syntax errors
jest.mock('@stellar/stellar-sdk', () => ({
  Horizon: { Server: jest.fn() },
  StrKey: { isValidEd25519PublicKey: jest.fn(() => true) }
}));

// Mock Prisma so it doesn't try to connect to a real database and crash
jest.mock('../prismaClient', () => ({
  prisma: {
    user: {
      findUnique: jest.fn().mockResolvedValue(null),
      findFirst: jest.fn().mockResolvedValue(null),
      findMany: jest.fn(),
      count: jest.fn(),
    },
    $transaction: jest.fn((ops) => Promise.all(ops)),
    $queryRaw: jest.fn().mockResolvedValue([{ '1': 1 }]),
  }
}));

const express = require('express');
const request = require('supertest');
const { validateMemo } = require('../server');
const { registerBodySchema } = require('../src/schemas');
const { validateSchema } = require('../src/middleware/validateSchema');

describe('validateMemo', () => {
  it('returns null if both memoType and memo are absent', () => {
    expect(validateMemo(undefined, undefined)).toBeNull();
    expect(validateMemo(null, null)).toBeNull();
    expect(validateMemo('', '')).toBeNull();
  });

  it('returns error if memoType is present but memo is absent', () => {
    expect(validateMemo('text', undefined)).toBe('memo is required when memo_type is provided.');
    expect(validateMemo('id', null)).toBe('memo is required when memo_type is provided.');
    expect(validateMemo('hash', '')).toBe('memo is required when memo_type is provided.');
  });

  it('returns error if memo is present but memoType is absent', () => {
    expect(validateMemo(undefined, '123')).toBe('memo_type is required when memo is provided.');
    expect(validateMemo(null, 'abc')).toBe('memo_type is required when memo is provided.');
    expect(validateMemo('', 'test')).toBe('memo_type is required when memo is provided.');
  });

  it('returns error if memoType is invalid', () => {
    expect(validateMemo('invalid_type', 'test')).toBe('memo_type must be one of: text, id, hash.');
    expect(validateMemo('number', '123')).toBe('memo_type must be one of: text, id, hash.');
  });

  describe('memo_type: text', () => {
    it('returns null for valid text memo (<= 28 bytes)', () => {
      expect(validateMemo('text', 'hello world')).toBeNull();
      expect(validateMemo('text', 'a'.repeat(28))).toBeNull();
    });

    it('returns error for text memo exceeding 28 bytes', () => {
      expect(validateMemo('text', 'a'.repeat(29))).toBe('memo of type text must not exceed 28 bytes.');
    });

    it('returns error for text memo exceeding 28 bytes', () => {
      // 'abcd' is 4 bytes. 7 of them = 28 bytes (valid), 8 = 32 bytes (invalid)
      expect(validateMemo('text', 'abcd'.repeat(7))).toBeNull();
      expect(validateMemo('text', 'abcd'.repeat(8))).toBe('memo of type text must not exceed 28 bytes.');
    });

    it('returns error for text memo with invalid UTF-8 bytes', () => {
      // Create a string from a Buffer with invalid UTF-8 bytes
      // When invalid UTF-8 is decoded, Node.js replaces it with U+FFFD
      const invalidUtf8Buffer = Buffer.from([0xFF, 0xFE, 0xFD]);
      const invalidUtf8String = invalidUtf8Buffer.toString('utf8');
      // This string will contain replacement characters (U+FFFD)
      expect(validateMemo('text', invalidUtf8String)).toBe('memo of type text must contain valid UTF-8 characters.');

      // Another invalid sequence that decodes to replacement chars
      const anotherInvalidBuffer = Buffer.from([0xC0, 0x80]);
      const anotherInvalidString = anotherInvalidBuffer.toString('utf8');
      expect(validateMemo('text', anotherInvalidString)).toBe('memo of type text must contain valid UTF-8 characters.');

      // Incomplete multibyte sequence
      const incompleteBuffer = Buffer.from([0xE0, 0x80]);
      const incompleteString = incompleteBuffer.toString('utf8');
      expect(validateMemo('text', incompleteString)).toBe('memo of type text must contain valid UTF-8 characters.');
    });

    it('accepts a text memo of exactly 28 bytes', () => {
      // 28 single-byte ASCII characters
      expect(validateMemo('text', 'a'.repeat(28))).toBeNull();
      // 7 4-byte emoji characters = 28 bytes
      const emoji28 = '😀'.repeat(7); // Each emoji is 4 bytes in UTF-8
      expect(validateMemo('text', emoji28)).toBeNull();
    });

    it('rejects a text memo of 29 bytes', () => {
      expect(validateMemo('text', 'a'.repeat(29))).toBe('memo of type text must not exceed 28 bytes.');
      // 8 4-byte emoji characters = 32 bytes, exceeds limit
      const emoji32 = '😀'.repeat(8);
      expect(validateMemo('text', emoji32)).toBe('memo of type text must not exceed 28 bytes.');
    });

    it('allows valid UTF-8 multibyte characters within 28 bytes', () => {
      // 'café' = 5 bytes (c=1, a=1, f=1, é=2)
      expect(validateMemo('text', 'café')).toBeNull();
      // Chinese characters: '你好' = 6 bytes (each is 3 bytes)
      expect(validateMemo('text', '你好')).toBeNull();
      // Mix of ASCII and multibyte
      expect(validateMemo('text', 'hello你好')).toBeNull();
    });
  });

  describe('memo_type: id', () => {
    it('returns null for valid id memo (<= 64-bit unsigned integer)', () => {
      expect(validateMemo('id', '1234567890')).toBeNull();
      expect(validateMemo('id', '18446744073709551615')).toBeNull(); // Max uint64
      expect(validateMemo('id', '0')).toBeNull();
    });

    it('returns error for id memo exceeding max uint64', () => {
      expect(validateMemo('id', '18446744073709551616')).toBe('memo of type id must be a valid 64-bit unsigned integer.');
    });

    it('returns error for id memo containing non-numeric characters', () => {
      expect(validateMemo('id', '123a')).toBe('memo of type id must be a valid 64-bit unsigned integer.');
      expect(validateMemo('id', '-1')).toBe('memo of type id must be a valid 64-bit unsigned integer.');
      expect(validateMemo('id', '123.45')).toBe('memo of type id must be a valid 64-bit unsigned integer.');
      expect(validateMemo('id', ' 123')).toBe('memo of type id must be a valid 64-bit unsigned integer.');
    });
  });

  describe('memo_type: hash', () => {
    it('returns null for valid hash memo (64 hex characters)', () => {
      const validHash = 'a'.repeat(64);
      expect(validateMemo('hash', validHash)).toBeNull();
      const validHashUpper = 'A'.repeat(64);
      expect(validateMemo('hash', validHashUpper)).toBeNull();
      const validHashMixed = '0123456789abcdef0123456789ABCDEF0123456789abcdef0123456789ABCDEF';
      expect(validateMemo('hash', validHashMixed)).toBeNull();
    });

    it('returns error for hash memo with invalid length', () => {
      expect(validateMemo('hash', 'a'.repeat(63))).toBe('memo of type hash must be a 64-character hex string (32 bytes).');
      expect(validateMemo('hash', 'a'.repeat(65))).toBe('memo of type hash must be a 64-character hex string (32 bytes).');
    });

    it('returns error for hash memo with invalid characters', () => {
      const invalidHash = 'g'.repeat(64); // 'g' is not hex
      expect(validateMemo('hash', invalidHash)).toBe('memo of type hash must be a 64-character hex string (32 bytes).');
    });
  });

  describe('non-string memo input validation (#321)', () => {
    it('returns error if memo is a number', () => {
      expect(validateMemo('text', 12345)).toBe('memo must be a string.');
      expect(validateMemo('id', 12345)).toBe('memo must be a string.');
      expect(validateMemo('hash', 12345)).toBe('memo must be a string.');
    });

    it('returns error if memo is an object', () => {
      expect(validateMemo('text', {})).toBe('memo must be a string.');
      expect(validateMemo('id', { id: '123' })).toBe('memo must be a string.');
      expect(validateMemo('hash', {})).toBe('memo must be a string.');
    });

    it('returns error if memo is a boolean', () => {
      expect(validateMemo('text', true)).toBe('memo must be a string.');
      expect(validateMemo('id', false)).toBe('memo must be a string.');
    });

    it('returns error if memo is an array', () => {
      expect(validateMemo('text', ['hello'])).toBe('memo must be a string.');
      expect(validateMemo('id', [1, 2, 3])).toBe('memo must be a string.');
    });
  });
});

describe('registerBodySchema memo format', () => {
  const app = express();
  app.use(express.json());
  app.post('/register', validateSchema({ body: registerBodySchema }), (req, res) => {
    res.json({ memo_type: req.body.memo_type, memo: req.body.memo });
  });

  const register = (memoType, memo) =>
    request(app)
      .post('/register')
      .send({ username: 'alice123', address: 'GABC123XYZ456789', memo_type: memoType, memo });

  it.each([
    ['text', 'hello world'],
    ['id', '0'],
    ['id', '18446744073709551615'],
    ['hash', 'a1'.repeat(32)],
    ['hash', 'AbCdEf12'.repeat(8)],
  ])('accepts memo_type %s with memo %s', async (memoType, memo) => {
    const res = await register(memoType, memo);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ memo_type: memoType, memo });
  });

  it.each([
    ['id', 'notanumber', 'memo of type id must be a valid 64-bit unsigned integer.'],
    ['id', '-1', 'memo of type id must be a valid 64-bit unsigned integer.'],
    ['id', '18446744073709551616', 'memo of type id must be a valid 64-bit unsigned integer.'],
    ['hash', 'g'.repeat(64), 'memo of type hash must be a 64-character hex string (32 bytes).'],
    ['hash', 'a'.repeat(63), 'memo of type hash must be a 64-character hex string (32 bytes).'],
    ['hash', 'a'.repeat(65), 'memo of type hash must be a 64-character hex string (32 bytes).'],
  ])('rejects memo_type %s with memo %s', async (memoType, memo, message) => {
    const res = await register(memoType, memo);
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('VALIDATION_FAILED');
    expect(res.body.error.details).toEqual([{ field: 'memo', message }]);
  });

  // `return` is not a supported registration memo type, so the schema passes it
  // on and validateMemo rejects it whatever the memo looks like.
  it('leaves memo_type return to validateMemo, which rejects it', async () => {
    const memo = 'a'.repeat(64);
    const res = await register('return', memo);
    expect(res.status).toBe(200);
    expect(validateMemo('return', memo)).toBe('memo_type must be one of: text, id, hash.');
  });
});
