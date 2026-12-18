import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { compileOutputSchema, stripSchemaAnnotations } from '../src/prompt-tool-schema.ts';
import {
  MAX_MUSIC_GEN_PROMPT_BYTES,
  normalizeMusicGenerationRequest,
} from '../src/gateway/native-music-request.ts';
import {
  MAX_VIDEO_GEN_PROMPT_BYTES,
  normalizeVideoGenerationRequest,
  sanitizeVideoFilename,
} from '../src/gateway/native-video-request.ts';
import {
  MAX_IMAGE_GEN_REFERENCE_IMAGES,
  normalizeImageGenerationRequest,
} from '../src/gateway/native-image-request.ts';
import { normalizeReferenceImages } from '../src/gateway/native-image-reference.ts';
import { TINY_PNG_DATA_URL } from './native-image-fixture.ts';

function hasErrorCode(code: string, status?: number): (err: unknown) => boolean {
  return (err: unknown): boolean => {
    if (!err || typeof err !== 'object') return false;
    const rec = err as { code?: unknown; status?: unknown };
    if (rec.code !== code) return false;
    if (status !== undefined && rec.status !== status) return false;
    return true;
  };
}

void describe('audit wave7 validation & schema bugfixes', () => {
  void describe('bug 1: stripSchemaAnnotations preserves own __proto__ key without mutating [[Prototype]]', () => {
    void it('preserves own "__proto__": null key so compileOutputSchema rejects UNSUPPORTED_OUTPUT_SCHEMA', () => {
      const parsed: unknown = JSON.parse('{"type":"object","__proto__":null}');
      const stripped = stripSchemaAnnotations(parsed) as Record<string, unknown>;
      assert.equal(Object.getPrototypeOf(stripped), Object.prototype);
      assert.equal(Object.hasOwn(stripped, '__proto__'), true);
      assert.equal(Object.getOwnPropertyDescriptor(stripped, '__proto__')?.value, null);
      assert.throws(
        () => compileOutputSchema(stripped),
        hasErrorCode('UNSUPPORTED_OUTPUT_SCHEMA', 400),
      );
    });

    void it('does not mutate [[Prototype]] when input contains own "__proto__": { polluted: true }', () => {
      const parsed: unknown = JSON.parse('{"type":"object","__proto__":{"polluted":true}}');
      const stripped = stripSchemaAnnotations(parsed) as Record<string, unknown>;
      assert.equal(Object.getPrototypeOf(stripped), Object.prototype);
      assert.equal('polluted' in stripped, false);
      assert.equal(Object.hasOwn(stripped, '__proto__'), true);
      assert.deepEqual(Object.getOwnPropertyDescriptor(stripped, '__proto__')?.value, { polluted: true });
    });
  });

  void describe('bug 2: normalizeMusicGenerationRequest handles non-positive and NaN maxPromptBytes', () => {
    void it('enforces MAX_MUSIC_GEN_PROMPT_BYTES when maxPromptBytes is NaN or Infinity', () => {
      const oversizedPrompt = 'a'.repeat(MAX_MUSIC_GEN_PROMPT_BYTES + 1);
      assert.throws(
        () => normalizeMusicGenerationRequest({ prompt: oversizedPrompt }, { maxPromptBytes: Number.NaN }),
        hasErrorCode('PROMPT_TOO_LARGE', 413),
      );
      assert.throws(
        () => normalizeMusicGenerationRequest({ prompt: oversizedPrompt }, { maxPromptBytes: Number.POSITIVE_INFINITY }),
        hasErrorCode('PROMPT_TOO_LARGE', 413),
      );
    });

    void it('falls back to MAX_MUSIC_GEN_PROMPT_BYTES instead of clamping to 1 when maxPromptBytes <= 0', () => {
      const zeroResult = normalizeMusicGenerationRequest({ prompt: 'ambient lo-fi piano' }, { maxPromptBytes: 0 });
      assert.equal(zeroResult.prompt, 'ambient lo-fi piano');
      const negResult = normalizeMusicGenerationRequest({ prompt: 'ambient lo-fi piano' }, { maxPromptBytes: -10 });
      assert.equal(negResult.prompt, 'ambient lo-fi piano');
    });
  });

  void describe('bug 3: normalizeVideoGenerationRequest handles non-positive and NaN maxPromptBytes', () => {
    void it('enforces MAX_VIDEO_GEN_PROMPT_BYTES when maxPromptBytes is NaN or Infinity', () => {
      const oversizedPrompt = 'a'.repeat(MAX_VIDEO_GEN_PROMPT_BYTES + 1);
      assert.throws(
        () => normalizeVideoGenerationRequest({ prompt: oversizedPrompt }, { maxPromptBytes: Number.NaN }),
        hasErrorCode('PROMPT_TOO_LARGE', 413),
      );
      assert.throws(
        () => normalizeVideoGenerationRequest({ prompt: oversizedPrompt }, { maxPromptBytes: Number.POSITIVE_INFINITY }),
        hasErrorCode('PROMPT_TOO_LARGE', 413),
      );
    });

    void it('falls back to MAX_VIDEO_GEN_PROMPT_BYTES instead of clamping to 1 when maxPromptBytes <= 0', () => {
      const zeroResult = normalizeVideoGenerationRequest({ prompt: 'ocean waves at sunset' }, { maxPromptBytes: 0 });
      assert.equal(zeroResult.prompt, 'ocean waves at sunset');
      const negResult = normalizeVideoGenerationRequest({ prompt: 'ocean waves at sunset' }, { maxPromptBytes: -5 });
      assert.equal(negResult.prompt, 'ocean waves at sunset');
    });
  });

  void describe('bug 4: maxReferenceImages NaN/Infinity/oversized cannot bypass reference image cap', () => {
    void it('normalizeImageGenerationRequest enforces MAX_IMAGE_GEN_REFERENCE_IMAGES for NaN, Infinity, and > max', () => {
      const tooManyImages = Array.from({ length: MAX_IMAGE_GEN_REFERENCE_IMAGES + 1 }, () => TINY_PNG_DATA_URL);
      assert.throws(
        () => normalizeImageGenerationRequest({ prompt: 'combine styles', images: tooManyImages }, { maxReferenceImages: Number.NaN }),
        hasErrorCode('IMAGE_COUNT_EXCEEDED', 413),
      );
      assert.throws(
        () => normalizeImageGenerationRequest({ prompt: 'combine styles', images: tooManyImages }, { maxReferenceImages: Number.POSITIVE_INFINITY }),
        hasErrorCode('IMAGE_COUNT_EXCEEDED', 413),
      );
      assert.throws(
        () => normalizeImageGenerationRequest({ prompt: 'combine styles', images: tooManyImages }, { maxReferenceImages: MAX_IMAGE_GEN_REFERENCE_IMAGES + 10 }),
        hasErrorCode('IMAGE_COUNT_EXCEEDED', 413),
      );
    });

    void it('normalizeReferenceImages enforces default cap when maxReferenceImages is NaN or Infinity', () => {
      const tooManyImages = Array.from({ length: MAX_IMAGE_GEN_REFERENCE_IMAGES + 1 }, () => TINY_PNG_DATA_URL);
      assert.throws(
        () => normalizeReferenceImages(tooManyImages, Number.NaN),
        hasErrorCode('IMAGE_COUNT_EXCEEDED', 413),
      );
      assert.throws(
        () => normalizeReferenceImages(tooManyImages, Number.POSITIVE_INFINITY),
        hasErrorCode('IMAGE_COUNT_EXCEEDED', 413),
      );
    });
  });

  void describe('bug 5: sanitizeVideoFilename requires an alphanumeric leading character', () => {
    void it('rejects "." and leading-punctuation names instead of producing "..mp4" or dotfile names', () => {
      assert.equal(sanitizeVideoFilename('.'), 'gemini-video.mp4');
      assert.equal(sanitizeVideoFilename('.', 'gif'), 'gemini-video.gif');
      assert.equal(sanitizeVideoFilename('.hidden.mp4'), 'gemini-video.mp4');
      assert.equal(sanitizeVideoFilename('-flag.mp4'), 'gemini-video.mp4');
      assert.equal(sanitizeVideoFilename('_leading.mp4'), 'gemini-video.mp4');
    });
  });
});
