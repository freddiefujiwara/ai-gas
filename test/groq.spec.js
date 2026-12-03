import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as Code from '../src/Code.js';

// Mocking GAS Global Objects
global.CacheService = {
  getScriptCache: vi.fn()
};

global.Utilities = {
  base64Encode: vi.fn(),
  newBlob: vi.fn(),
  computeDigest: vi.fn(),
  DigestAlgorithm: { SHA_256: 'SHA_256' },
  Charset: { UTF_8: 'UTF_8' }
};

global.ContentService = {
  createTextOutput: vi.fn(),
  MimeType: {
    JSON: 'application/json'
  }
};

global.PropertiesService = {
  getScriptProperties: vi.fn()
};

global.UrlFetchApp = {
  fetch: vi.fn()
};

describe('Code.js', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    global.Utilities.computeDigest.mockReturnValue([9, 8, 7]);
    global.PropertiesService.getScriptProperties.mockReturnValue({
      getProperty: vi.fn((name) => (name === 'GROQ_TOKEN' ? 'test-token' : 'api-key'))
    });
  });

  describe('doGet', () => {
    it('should return error if prompt is missing', () => {
      const e = { parameter: {} };
      const mockOutput = { setMimeType: vi.fn() };
      global.ContentService.createTextOutput.mockReturnValue(mockOutput);

      const result = Code.doGet(e);

      expect(global.ContentService.createTextOutput).toHaveBeenCalledWith(
        JSON.stringify({ error: "Parameter 'p' is required." })
      );
      expect(result).toBe(mockOutput);
    });

    it('should return cached response if available', () => {
      const e = { parameter: { p: 'hello', token: 'test-token' } };
      const mockCache = {
        get: vi.fn().mockReturnValue(JSON.stringify({ status: 'success', content: 'cached answer' })),
        put: vi.fn()
      };
      global.CacheService.getScriptCache.mockReturnValue(mockCache);

      const mockBlob = { getBytes: vi.fn().mockReturnValue([1, 2, 3]) };
      global.Utilities.newBlob.mockReturnValue(mockBlob);
      global.Utilities.base64Encode.mockReturnValue('encodedKey');

      const mockOutput = { setMimeType: vi.fn() };
      global.ContentService.createTextOutput.mockReturnValue(mockOutput);

      const result = Code.doGet(e);

      expect(mockCache.get).toHaveBeenCalledWith('groq_encodedKey');
      expect(global.ContentService.createTextOutput).toHaveBeenCalledWith(
        JSON.stringify({
          prompt: 'hello',
          answer: 'cached answer',
          cached: true
        })
      );
      expect(result).toBe(mockOutput);
    });

    it('should discard legacy cached strings that are not JSON and call Groq', () => {
      const e = { parameter: { p: 'hello', token: 'test-token' } };
      const mockCache = { get: vi.fn().mockReturnValue('cached answer'), put: vi.fn() };
      global.CacheService.getScriptCache.mockReturnValue(mockCache);

      const mockBlob = { getBytes: vi.fn().mockReturnValue([1, 2, 3]) };
      global.Utilities.newBlob.mockReturnValue(mockBlob);
      global.Utilities.base64Encode.mockReturnValue('encodedKey');

      // callGroq mocks
      const mockProperties = { getProperty: vi.fn((name) => (name === 'GROQ_TOKEN' ? 'test-token' : 'api-key')) };
      global.PropertiesService.getScriptProperties.mockReturnValue(mockProperties);

      const mockResponse = { getContentText: vi.fn().mockReturnValue(JSON.stringify({
        choices: [{ message: { content: 'fresh answer' } }]
      })) };
      global.UrlFetchApp.fetch.mockReturnValue(mockResponse);

      const mockOutput = { setMimeType: vi.fn() };
      global.ContentService.createTextOutput.mockReturnValue(mockOutput);

      const result = Code.doGet(e);

      expect(mockCache.get).toHaveBeenCalledWith('groq_encodedKey');
      expect(global.UrlFetchApp.fetch).toHaveBeenCalled();
      expect(mockCache.put).toHaveBeenCalledWith(
        'groq_encodedKey',
        JSON.stringify({ status: 'success', content: 'fresh answer' }),
        21600
      );
      expect(global.ContentService.createTextOutput).toHaveBeenCalledWith(
        JSON.stringify({
          prompt: 'hello',
          answer: 'fresh answer',
          cached: false
        })
      );
      expect(result).toBe(mockOutput);
    });

    it('should discard cached JSON missing content and call Groq', () => {
      const e = { parameter: { p: 'hello', token: 'test-token' } };
      const mockCache = {
        get: vi.fn().mockReturnValue(JSON.stringify({ status: 'success' })),
        put: vi.fn()
      };
      global.CacheService.getScriptCache.mockReturnValue(mockCache);

      const mockBlob = { getBytes: vi.fn().mockReturnValue([1, 2, 3]) };
      global.Utilities.newBlob.mockReturnValue(mockBlob);
      global.Utilities.base64Encode.mockReturnValue('encodedKey');

      const mockProperties = { getProperty: vi.fn((name) => (name === 'GROQ_TOKEN' ? 'test-token' : 'api-key')) };
      global.PropertiesService.getScriptProperties.mockReturnValue(mockProperties);

      const mockResponse = { getContentText: vi.fn().mockReturnValue(JSON.stringify({
        choices: [{ message: { content: 'fresh answer' } }]
      })) };
      global.UrlFetchApp.fetch.mockReturnValue(mockResponse);

      const mockOutput = { setMimeType: vi.fn() };
      global.ContentService.createTextOutput.mockReturnValue(mockOutput);

      const result = Code.doGet(e);

      expect(mockCache.get).toHaveBeenCalledWith('groq_encodedKey');
      expect(global.UrlFetchApp.fetch).toHaveBeenCalled();
      expect(mockCache.put).toHaveBeenCalledWith(
        'groq_encodedKey',
        JSON.stringify({ status: 'success', content: 'fresh answer' }),
        21600
      );
      expect(global.ContentService.createTextOutput).toHaveBeenCalledWith(
        JSON.stringify({
          prompt: 'hello',
          answer: 'fresh answer',
          cached: false
        })
      );
      expect(result).toBe(mockOutput);
    });

    it('should call Groq and cache result if not in cache', () => {
      const e = { parameter: { p: 'hello', token: 'test-token' } };
      const mockCache = { get: vi.fn().mockReturnValue(null), put: vi.fn() };
      global.CacheService.getScriptCache.mockReturnValue(mockCache);

      const mockBlob = { getBytes: vi.fn().mockReturnValue([1, 2, 3]) };
      global.Utilities.newBlob.mockReturnValue(mockBlob);
      global.Utilities.base64Encode.mockReturnValue('encodedKey');

      // callGroq mocks
      const mockProperties = { getProperty: vi.fn((name) => (name === 'GROQ_TOKEN' ? 'test-token' : 'api-key')) };
      global.PropertiesService.getScriptProperties.mockReturnValue(mockProperties);

      const mockResponse = { getContentText: vi.fn().mockReturnValue(JSON.stringify({
        choices: [{ message: { content: 'groq answer' } }]
      })) };
      global.UrlFetchApp.fetch.mockReturnValue(mockResponse);

      const mockOutput = { setMimeType: vi.fn() };
      global.ContentService.createTextOutput.mockReturnValue(mockOutput);

      const result = Code.doGet(e);

      expect(mockCache.put).toHaveBeenCalledWith(
        'groq_encodedKey',
        JSON.stringify({ status: 'success', content: 'groq answer' }),
        21600
      );
      expect(global.ContentService.createTextOutput).toHaveBeenCalledWith(
        JSON.stringify({
          prompt: 'hello',
          answer: 'groq answer',
          cached: false
        })
      );
      expect(result).toBe(mockOutput);
    });

    it('should bypass cache if parameter cache is no', () => {
      const e = { parameter: { p: 'hello', cache: 'no', token: 'test-token' } };
      const mockCache = { get: vi.fn().mockReturnValue('cached answer'), put: vi.fn() };
      global.CacheService.getScriptCache.mockReturnValue(mockCache);

      const mockBlob = { getBytes: vi.fn().mockReturnValue([1, 2, 3]) };
      global.Utilities.newBlob.mockReturnValue(mockBlob);
      global.Utilities.base64Encode.mockReturnValue('encodedKey');

      // callGroq mocks
      const mockProperties = { getProperty: vi.fn((name) => (name === 'GROQ_TOKEN' ? 'test-token' : 'api-key')) };
      global.PropertiesService.getScriptProperties.mockReturnValue(mockProperties);

      const mockResponse = { getContentText: vi.fn().mockReturnValue(JSON.stringify({
        choices: [{ message: { content: 'fresh answer' } }]
      })) };
      global.UrlFetchApp.fetch.mockReturnValue(mockResponse);

      const mockOutput = { setMimeType: vi.fn() };
      global.ContentService.createTextOutput.mockReturnValue(mockOutput);

      const result = Code.doGet(e);

      // Verify cache was NOT queried
      expect(mockCache.get).not.toHaveBeenCalled();

      // Verify Groq was called
      expect(global.UrlFetchApp.fetch).toHaveBeenCalled();

      expect(global.ContentService.createTextOutput).toHaveBeenCalledWith(
        JSON.stringify({
          prompt: 'hello',
          answer: 'fresh answer',
          cached: false
        })
      );
      expect(result).toBe(mockOutput);
    });

    it('should not cache failed Groq responses', () => {
      const e = { parameter: { p: 'hello', token: 'test-token' } };
      const mockCache = { get: vi.fn().mockReturnValue(null), put: vi.fn() };
      global.CacheService.getScriptCache.mockReturnValue(mockCache);

      const mockBlob = { getBytes: vi.fn().mockReturnValue([1, 2, 3]) };
      global.Utilities.newBlob.mockReturnValue(mockBlob);
      global.Utilities.base64Encode.mockReturnValue('encodedKey');

      const mockProperties = { getProperty: vi.fn((name) => (name === 'GROQ_TOKEN' ? 'test-token' : 'api-key')) };
      global.PropertiesService.getScriptProperties.mockReturnValue(mockProperties);

      global.UrlFetchApp.fetch.mockImplementation(() => {
        throw new Error('Network Error');
      });

      const mockOutput = { setMimeType: vi.fn() };
      global.ContentService.createTextOutput.mockReturnValue(mockOutput);

      const result = Code.doGet(e);

      expect(mockCache.put).not.toHaveBeenCalled();
      expect(global.ContentService.createTextOutput).toHaveBeenCalledWith(
        JSON.stringify({
          prompt: 'hello',
          answer: 'Error: Network Error',
          cached: false
        })
      );
      expect(result).toBe(mockOutput);
    });
  });

  describe('doPost', () => {
    const setupCacheHit = () => {
      const mockCache = {
        get: vi.fn().mockReturnValue(JSON.stringify({ status: 'success', content: 'cached answer' })),
        put: vi.fn()
      };
      global.CacheService.getScriptCache.mockReturnValue(mockCache);
      const mockBlob = { getBytes: vi.fn().mockReturnValue([1, 2, 3]) };
      global.Utilities.newBlob.mockReturnValue(mockBlob);
      global.Utilities.base64Encode.mockReturnValue('encodedKey');
      const mockOutput = { setMimeType: vi.fn() };
      global.ContentService.createTextOutput.mockReturnValue(mockOutput);
      return mockOutput;
    };

    it('should accept a JSON body with p and return the answer', () => {
      const mockOutput = setupCacheHit();
      const e = { postData: { contents: JSON.stringify({ p: 'hello', token: 'test-token' }) } };

      const result = Code.doPost(e);

      expect(global.ContentService.createTextOutput).toHaveBeenCalledWith(
        JSON.stringify({ prompt: 'hello', answer: 'cached answer', cached: true })
      );
      expect(result).toBe(mockOutput);
    });

    it('should accept a raw text body as the prompt', () => {
      const mockCache = { get: vi.fn().mockReturnValue(null), put: vi.fn() };
      global.CacheService.getScriptCache.mockReturnValue(mockCache);
      const mockBlob = { getBytes: vi.fn().mockReturnValue([1, 2, 3]) };
      global.Utilities.newBlob.mockReturnValue(mockBlob);
      global.Utilities.base64Encode.mockReturnValue('encodedKey');
      const mockProperties = { getProperty: vi.fn((name) => (name === 'GROQ_TOKEN' ? 'test-token' : 'api-key')) };
      global.PropertiesService.getScriptProperties.mockReturnValue(mockProperties);
      const mockResponse = { getContentText: vi.fn().mockReturnValue(JSON.stringify({
        choices: [{ message: { content: 'fresh answer' } }]
      })) };
      global.UrlFetchApp.fetch.mockReturnValue(mockResponse);
      const mockOutput = { setMimeType: vi.fn() };
      global.ContentService.createTextOutput.mockReturnValue(mockOutput);

      const result = Code.doPost({ postData: { contents: 'hello' }, parameter: { token: 'test-token' } });

      expect(global.ContentService.createTextOutput).toHaveBeenCalledWith(
        JSON.stringify({ prompt: 'hello', answer: 'fresh answer', cached: false })
      );
      expect(result).toBe(mockOutput);
    });

    it('should return error if the body is empty', () => {
      const mockOutput = { setMimeType: vi.fn() };
      global.ContentService.createTextOutput.mockReturnValue(mockOutput);

      const result = Code.doPost({ postData: { contents: '' } });

      expect(global.ContentService.createTextOutput).toHaveBeenCalledWith(
        JSON.stringify({ error: "Parameter 'p' is required." })
      );
      expect(result).toBe(mockOutput);
    });
  });

  describe('authorization', () => {
    const setupOutput = () => {
      const mockOutput = { setMimeType: vi.fn() };
      global.ContentService.createTextOutput.mockReturnValue(mockOutput);
      return mockOutput;
    };

    it('should reject a GET request without a token', () => {
      setupOutput();

      Code.doGet({ parameter: { p: 'hello' } });

      expect(global.ContentService.createTextOutput).toHaveBeenCalledWith(
        JSON.stringify({ error: 'Unauthorized.' })
      );
      expect(global.UrlFetchApp.fetch).not.toHaveBeenCalled();
    });

    it('should reject a GET request with a wrong token', () => {
      setupOutput();

      Code.doGet({ parameter: { p: 'hello', token: 'wrong' } });

      expect(global.ContentService.createTextOutput).toHaveBeenCalledWith(
        JSON.stringify({ error: 'Unauthorized.' })
      );
    });

    it('should reject every request when GROQ_TOKEN is not set', () => {
      global.PropertiesService.getScriptProperties.mockReturnValue({
        getProperty: vi.fn().mockReturnValue(null)
      });
      setupOutput();

      Code.doGet({ parameter: { p: 'hello', token: 'test-token' } });

      expect(global.ContentService.createTextOutput).toHaveBeenCalledWith(
        JSON.stringify({ error: 'Unauthorized.' })
      );
    });

    it('should reject a POST request without a token', () => {
      setupOutput();

      Code.doPost({ postData: { contents: JSON.stringify({ p: 'hello' }) } });

      expect(global.ContentService.createTextOutput).toHaveBeenCalledWith(
        JSON.stringify({ error: 'Unauthorized.' })
      );
      expect(global.UrlFetchApp.fetch).not.toHaveBeenCalled();
    });

    it('should reject a prompt over the length limit', () => {
      setupOutput();

      Code.doGet({ parameter: { p: 'x'.repeat(20001), token: 'test-token' } });

      expect(global.ContentService.createTextOutput).toHaveBeenCalledWith(
        JSON.stringify({ error: 'Prompt is too long.' })
      );
      expect(global.UrlFetchApp.fetch).not.toHaveBeenCalled();
    });
  });

  describe('cache key', () => {
    it('should use different cache keys for prompts that share a long prefix', () => {
      const mockCache = { get: vi.fn().mockReturnValue(null), put: vi.fn() };
      global.CacheService.getScriptCache.mockReturnValue(mockCache);
      global.Utilities.computeDigest.mockImplementation((algo, value) => [value.length, value.charCodeAt(value.length - 1)]);
      global.Utilities.base64Encode.mockImplementation((bytes) => 'k' + bytes.join('-'));
      const mockProperties = { getProperty: vi.fn((name) => (name === 'GROQ_TOKEN' ? 'test-token' : 'api-key')) };
      global.PropertiesService.getScriptProperties.mockReturnValue(mockProperties);
      global.UrlFetchApp.fetch.mockReturnValue({
        getContentText: vi.fn().mockReturnValue(JSON.stringify({
          choices: [{ message: { content: 'ans' } }]
        }))
      });
      const mockOutput = { setMimeType: vi.fn() };
      global.ContentService.createTextOutput.mockReturnValue(mockOutput);

      const prefix = 'same long instruction prefix '.repeat(10);
      Code.doGet({ parameter: { p: prefix + 'A', token: 'test-token' } });
      Code.doGet({ parameter: { p: prefix + 'B', token: 'test-token' } });

      const keys = mockCache.get.mock.calls.map((c) => c[0]);
      expect(keys[0]).not.toBe(keys[1]);
    });
  });

  describe('JSON output', () => {
    it('should create text output with JSON mime type', () => {
      const mockOutput = { setMimeType: vi.fn() };
      global.ContentService.createTextOutput.mockReturnValue(mockOutput);

      const result = Code.doGet({ parameter: { p: 'hello' } });

      expect(global.ContentService.createTextOutput).toHaveBeenCalledWith(
        JSON.stringify({ error: 'Unauthorized.' })
      );
      expect(mockOutput.setMimeType).toHaveBeenCalledWith('application/json');
      expect(result).toBe(mockOutput);
    });
  });

  describe('callGroq', () => {
    it('should fetch from Groq API and return content', () => {
      const prompt = 'hello';
      const mockProperties = { getProperty: vi.fn((key) => (key === 'GROQ_API_KEY' ? 'api-key' : null)) };
      global.PropertiesService.getScriptProperties.mockReturnValue(mockProperties);

      const mockResponse = { getContentText: vi.fn().mockReturnValue(JSON.stringify({
        choices: [{ message: { content: 'groq answer' } }]
      })) };
      global.UrlFetchApp.fetch.mockReturnValue(mockResponse);

      const result = Code.callGroq(prompt);

      expect(global.UrlFetchApp.fetch).toHaveBeenCalledWith(
        "https://api.groq.com/openai/v1/chat/completions",
        expect.objectContaining({
          method: "post",
          headers: { Authorization: "Bearer api-key" },
          payload: JSON.stringify({
            model: "openai/gpt-oss-120b",
            messages: [{ role: "user", content: prompt }],
            temperature: 0.7
          })
        })
      );
      expect(result).toEqual({ status: 'success', content: 'groq answer' });
    });

    it('should use the GROQ_MODEL script property when set', () => {
      const prompt = 'hello';
      const mockProperties = {
        getProperty: vi.fn((key) => (key === 'GROQ_API_KEY' ? 'api-key' : 'custom-model-x'))
      };
      global.PropertiesService.getScriptProperties.mockReturnValue(mockProperties);

      const mockResponse = { getContentText: vi.fn().mockReturnValue(JSON.stringify({
        choices: [{ message: { content: 'groq answer' } }]
      })) };
      global.UrlFetchApp.fetch.mockReturnValue(mockResponse);

      Code.callGroq(prompt);

      const payload = JSON.parse(global.UrlFetchApp.fetch.mock.calls[0][1].payload);
      expect(payload.model).toBe('custom-model-x');
    });

    it('should return error message if fetch fails', () => {
      const prompt = 'hello';
      const mockProperties = { getProperty: vi.fn().mockReturnValue('api-key') };
      global.PropertiesService.getScriptProperties.mockReturnValue(mockProperties);

      global.UrlFetchApp.fetch.mockImplementation(() => {
        throw new Error('Network Error');
      });

      const result = Code.callGroq(prompt);

      expect(result).toEqual({ status: 'error', content: 'Error: Network Error' });
    });

    it('should return error when response lacks content', () => {
      const prompt = 'hello';
      const mockProperties = { getProperty: vi.fn().mockReturnValue('api-key') };
      global.PropertiesService.getScriptProperties.mockReturnValue(mockProperties);

      const mockResponse = { getContentText: vi.fn().mockReturnValue(JSON.stringify({
        error: { message: 'Bad response' }
      })) };
      global.UrlFetchApp.fetch.mockReturnValue(mockResponse);

      const result = Code.callGroq(prompt);

      expect(result).toEqual({ status: 'error', content: 'Bad response' });
    });

    it('should return default error when response has no message', () => {
      const prompt = 'hello';
      const mockProperties = { getProperty: vi.fn().mockReturnValue('api-key') };
      global.PropertiesService.getScriptProperties.mockReturnValue(mockProperties);

      const mockResponse = { getContentText: vi.fn().mockReturnValue(JSON.stringify({})) };
      global.UrlFetchApp.fetch.mockReturnValue(mockResponse);

      const result = Code.callGroq(prompt);

      expect(result).toEqual({ status: 'error', content: 'Unexpected response format' });
    });
  });

  describe('legacy model selection', () => {
    // GROQ_MODEL property unset, so the built-in default applies
    // unless an allowlisted model is named.
    const setupModelMocks = ({ cacheGet = null } = {}) => {
      const mockCache = { get: vi.fn().mockReturnValue(cacheGet), put: vi.fn() };
      global.CacheService.getScriptCache.mockReturnValue(mockCache);
      global.Utilities.base64Encode.mockReturnValue('encodedKey');
      const mockProperties = {
        getProperty: vi.fn((name) => {
          if (name === 'GROQ_TOKEN') return 'test-token';
          if (name === 'GROQ_API_KEY') return 'api-key';
          return null;
        })
      };
      global.PropertiesService.getScriptProperties.mockReturnValue(mockProperties);
      global.UrlFetchApp.fetch.mockReturnValue({
        getContentText: vi.fn().mockReturnValue(JSON.stringify({
          choices: [{ message: { content: 'fresh answer' } }]
        }))
      });
      const mockOutput = { setMimeType: vi.fn() };
      global.ContentService.createTextOutput.mockReturnValue(mockOutput);
      return { mockCache, mockOutput };
    };
    const fetchedModel = () => JSON.parse(global.UrlFetchApp.fetch.mock.calls[0][1].payload).model;

    it('should pass an allowlisted model from a legacy POST body to Groq', () => {
      const { mockCache } = setupModelMocks();

      const result = Code.doPost({
        postData: { contents: JSON.stringify({ p: 'hello', token: 'test-token', model: 'qwen/qwen3.8-27b' }) }
      });

      expect(fetchedModel()).toBe('qwen/qwen3.8-27b');
      // The cache key is namespaced by the requested model.
      expect(global.Utilities.computeDigest).toHaveBeenCalledWith(
        'SHA_256', 'qwen/qwen3.8-27b\nhello', 'UTF_8'
      );
      expect(mockCache.put).toHaveBeenCalledWith(
        'groq_encodedKey',
        JSON.stringify({ status: 'success', content: 'fresh answer' }),
        21600
      );
      expect(global.ContentService.createTextOutput).toHaveBeenCalledWith(
        JSON.stringify({ prompt: 'hello', answer: 'fresh answer', cached: false })
      );
      expect(result).toBeDefined();
    });

    it('should serve a legacy POST with a model from its own cache entry', () => {
      setupModelMocks({
        cacheGet: JSON.stringify({ status: 'success', content: 'qwen cached answer' })
      });

      Code.doPost({
        postData: { contents: JSON.stringify({ p: 'hello', token: 'test-token', model: 'qwen/qwen3.8-27b' }) }
      });

      expect(global.UrlFetchApp.fetch).not.toHaveBeenCalled();
      expect(global.ContentService.createTextOutput).toHaveBeenCalledWith(
        JSON.stringify({ prompt: 'hello', answer: 'qwen cached answer', cached: true })
      );
    });

    it('should not serve an answer cached without a model to a request naming one', () => {
      const mockCache = {
        get: vi.fn((key) => (key === 'groq_k5-111'
          ? JSON.stringify({ status: 'success', content: 'default model answer' })
          : null)),
        put: vi.fn()
      };
      global.CacheService.getScriptCache.mockReturnValue(mockCache);
      global.Utilities.computeDigest.mockImplementation(
        (algo, value) => [value.length, value.charCodeAt(value.length - 1)]
      );
      global.Utilities.base64Encode.mockImplementation((bytes) => 'k' + bytes.join('-'));
      const mockProperties = {
        getProperty: vi.fn((name) => {
          if (name === 'GROQ_TOKEN') return 'test-token';
          if (name === 'GROQ_API_KEY') return 'api-key';
          return null;
        })
      };
      global.PropertiesService.getScriptProperties.mockReturnValue(mockProperties);
      global.UrlFetchApp.fetch.mockReturnValue({
        getContentText: vi.fn().mockReturnValue(JSON.stringify({
          choices: [{ message: { content: 'qwen answer' } }]
        }))
      });
      const mockOutput = { setMimeType: vi.fn() };
      global.ContentService.createTextOutput.mockReturnValue(mockOutput);

      // Without a model the cached answer is served, as before.
      Code.doPost({ postData: { contents: JSON.stringify({ p: 'hello', token: 'test-token' }) } });
      expect(global.UrlFetchApp.fetch).not.toHaveBeenCalled();
      expect(global.ContentService.createTextOutput).toHaveBeenCalledWith(
        JSON.stringify({ prompt: 'hello', answer: 'default model answer', cached: true })
      );

      // Naming qwen must miss that entry and call Groq with qwen.
      Code.doPost({
        postData: { contents: JSON.stringify({ p: 'hello', token: 'test-token', model: 'qwen/qwen3.8-27b' }) }
      });
      expect(mockCache.get).toHaveBeenCalledWith('groq_k22-111');
      expect(fetchedModel()).toBe('qwen/qwen3.8-27b');
      expect(global.ContentService.createTextOutput).toHaveBeenCalledWith(
        JSON.stringify({ prompt: 'hello', answer: 'qwen answer', cached: false })
      );
    });

    it('should keep the legacy cache key and default model when no model is named', () => {
      setupModelMocks();

      Code.doPost({ postData: { contents: JSON.stringify({ p: 'hello', token: 'test-token' }) } });

      expect(global.Utilities.computeDigest).toHaveBeenCalledWith('SHA_256', 'hello', 'UTF_8');
      expect(fetchedModel()).toBe('openai/gpt-oss-120b');
    });

    it('should ignore a model that is not on the allowlist', () => {
      setupModelMocks();

      Code.doPost({
        postData: { contents: JSON.stringify({ p: 'hello', token: 'test-token', model: 'evil/model' }) }
      });

      expect(global.Utilities.computeDigest).toHaveBeenCalledWith('SHA_256', 'hello', 'UTF_8');
      expect(fetchedModel()).toBe('openai/gpt-oss-120b');
    });

    it('should pass an allowlisted model from a legacy GET parameter to Groq', () => {
      setupModelMocks();

      Code.doGet({ parameter: { p: 'hello', token: 'test-token', model: 'openai/gpt-oss-20b' } });

      expect(fetchedModel()).toBe('openai/gpt-oss-20b');
    });

    it('should pass a requested model through callGroq', () => {
      const mockProperties = {
        getProperty: vi.fn((name) => (name === 'GROQ_API_KEY' ? 'api-key' : null))
      };
      global.PropertiesService.getScriptProperties.mockReturnValue(mockProperties);
      global.UrlFetchApp.fetch.mockReturnValue({
        getContentText: vi.fn().mockReturnValue(JSON.stringify({
          choices: [{ message: { content: 'groq answer' } }]
        }))
      });

      Code.callGroq('hello', 'qwen/qwen3.8-27b');
      expect(fetchedModel()).toBe('qwen/qwen3.8-27b');

      Code.callGroq('hello', 'not-a-model');
      const secondPayload = JSON.parse(global.UrlFetchApp.fetch.mock.calls[1][1].payload);
      expect(secondPayload.model).toBe('openai/gpt-oss-120b');
    });
  });
});
