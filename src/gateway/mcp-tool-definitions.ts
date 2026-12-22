// MCP tool catalog definitions (input: feature flags + model list; output: frozen tool definitions).
import {
  MODEL_SPECS,
  NATIVE_YOUTUBE_THINKING_LEVELS,
  REASONING_EFFORT_LEVELS,
  SYNCHRONOUS_THINKING_LEVELS,
} from '../openai-contract.ts';
import { IMAGE_GEN_ASPECT_RATIOS, MAX_IMAGE_GEN_REFERENCE_IMAGES } from './native-image-generation.ts';
import { MUSIC_GEN_FORMATS } from './native-music-generation.ts';
import { MAX_VIDEO_GEN_REFERENCE_IMAGES, VIDEO_GEN_ASPECT_RATIOS, VIDEO_GEN_FORMATS } from './native-video-generation.ts';

export const MAX_MCP_TOOL_IMAGES = 16;

export const MCP_THINKING_LEVELS: Readonly<Record<string, number>> = Object.freeze({
  off: 0,
  ...REASONING_EFFORT_LEVELS,
});

const ASK_THINKING_STRINGS: readonly string[] = Object.freeze([
  ...SYNCHRONOUS_THINKING_LEVELS.map(String),
  ...Object.keys(MCP_THINKING_LEVELS),
]);
const YOUTUBE_THINKING_LEVELS: readonly number[] = Object.freeze(
  [...new Set(Object.values(NATIVE_YOUTUBE_THINKING_LEVELS).flat())].sort((a, b) => a - b),
);
const YOUTUBE_THINKING_STRINGS: readonly string[] = Object.freeze([
  ...YOUTUBE_THINKING_LEVELS.map(String),
  ...Object.keys(MCP_THINKING_LEVELS).filter((key) =>
    YOUTUBE_THINKING_LEVELS.includes(MCP_THINKING_LEVELS[key] as number),
  ),
]);

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  _meta?: unknown;
  [key: string]: unknown;
}

export interface McpToolDefinitionsOptions {
  models?: readonly string[] | undefined;
  includeYoutube?: boolean | undefined;
}

function thinkingLevelSchema(
  description: string,
  levels: readonly number[] = SYNCHRONOUS_THINKING_LEVELS,
  strings: readonly string[] = ASK_THINKING_STRINGS,
): Record<string, unknown> {
  return {
    oneOf: [
      { type: 'integer', enum: [...levels] },
      { type: 'string', enum: [...strings] },
    ],
    description,
  };
}

function attachmentArraySchema(
  maxItems: number,
  description: string,
  properties: Record<string, unknown>,
): Record<string, unknown> {
  return {
    type: 'array',
    maxItems,
    description,
    items: {
      type: 'object',
      additionalProperties: false,
      properties,
    },
  };
}

export function buildMcpToolDefinitions({ models = Object.keys(MODEL_SPECS), includeYoutube = false }: McpToolDefinitionsOptions = {}): ReadonlyArray<McpToolDefinition> {
  const imageItemProperties = {
    url: {
      type: 'string',
      description: 'data:image/(png|jpeg|webp|gif);base64,... URL.',
    },
    path: {
      type: 'string',
      description: 'Local PNG/JPEG/WebP/GIF path (max 20 MiB).',
    },
  };

  const documentItemProperties = {
    url: {
      type: 'string',
      description: 'data:application/pdf;base64,... URL.',
    },
    path: {
      type: 'string',
      description: 'Local PDF path (max 20 MiB).',
    },
  };

  return Object.freeze([
    {
      name: 'ask_gemini',
      description: 'Ask Gemini (256k Neon/Carbon/Helium; 128k Helium Low, Flash Lite, or Auto) for review, long-context, PDF, or image analysis.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['prompt'],
        properties: {
          prompt: {
            type: 'string',
            description: 'Prompt or question for Gemini.',
          },
          system: {
            type: 'string',
            description: 'Optional system instructions.',
          },
          model: {
            type: 'string',
            enum: [...models],
            description:
              'Model ID (omit to use default): gemini-neon (256k), gemini-carbon (Pro/Ultra, 256k), gemini-helium (fast, 256k), gemini-auto (128k)' +
              (models.includes('gemini-auto') ? ', gemini-auto (Free/dynamic).' : '.'),
          },
          thinking_level: thinkingLevelSchema('Thinking depth: 0/off/minimal, 1/low, 4/medium, 2/high/xhigh (default: 2). Ignored by models without a thinking control (gemini-auto).'),
          images: attachmentArraySchema(
            MAX_MCP_TOOL_IMAGES,
            `Optional PNG/JPEG/WebP/GIF files or data URLs (max ${String(MAX_MCP_TOOL_IMAGES)} combined with documents).`,
            imageItemProperties,
          ),
          documents: attachmentArraySchema(
            MAX_MCP_TOOL_IMAGES,
            `Optional PDF files or data:application/pdf;base64,... URLs (max ${String(MAX_MCP_TOOL_IMAGES)} combined with images).`,
            documentItemProperties,
          ),
        },
      },
    },
    {
      name: 'gemini_search',
      description: 'Google Search via Gemini Auto in temporary chat. Requires a verified Google invocation; includes citations when available.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['query'],
        properties: {
          query: {
            type: 'string',
            description: 'Public web search query (max ~16 KiB).',
          },
          system: {
            type: 'string',
            description: 'Optional formatting instructions.',
          },
        },
      },
    },
    ...(includeYoutube
      ? [
          {
            name: 'gemini_youtube',
            description: 'Analyze a public YouTube video via Gemini youtube_tool (non-temporary chat; best-effort cleanup).',
            inputSchema: {
              type: 'object',
              additionalProperties: false,
              required: ['url'],
              properties: {
                url: {
                  type: 'string',
                  description: 'Public YouTube URL (watch, youtu.be, shorts, live).',
                },
                prompt: {
                  type: 'string',
                  description: 'Question or analysis request (default: summary with timestamps).',
                },
                system: {
                  type: 'string',
                  description: 'Optional formatting instructions.',
                },
                model: {
                  type: 'string',
                  enum: ['gemini-helium', 'gemini-neon'],
                  description: 'gemini-helium (default) or gemini-neon (thinking 2).',
                },
                thinking_level: thinkingLevelSchema(
                  '0..2 or off/none/minimal/low/high/xhigh on gemini-helium (default: 1); 2 or high/xhigh only on gemini-neon.',
                  YOUTUBE_THINKING_LEVELS,
                  YOUTUBE_THINKING_STRINGS,
                ),
              },
            },
          },
        ]
      : []),
    {
      name: 'gemini_generate_image',
      description: 'Generate or edit an image via Nano Banana (temporaryChat: true; supports aspect_ratio and reference images).',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['prompt'],
        properties: {
          prompt: {
            type: 'string',
            description: 'Image description or editing instruction.',
          },
          aspect_ratio: {
            type: 'string',
            enum: [...IMAGE_GEN_ASPECT_RATIOS],
            description: 'Optional aspect ratio (e.g. "1:1", "16:9", "9:16").',
          },
          images: attachmentArraySchema(
            MAX_IMAGE_GEN_REFERENCE_IMAGES,
            `Optional reference images for editing (max ${String(MAX_IMAGE_GEN_REFERENCE_IMAGES)}).`,
            imageItemProperties,
          ),
          output_path: {
            type: 'string',
            description: 'Optional local path to save the image (default: temp dir).',
          },
        },
      },
    },
    {
      name: 'gemini_generate_music',
      description: 'Generate an original MP3/MP4 music track (optional cover art) via Lyria 3.5 (temporaryChat: true).',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['prompt'],
        properties: {
          prompt: {
            type: 'string',
            description: 'Style, mood, instruments, tempo, or lyrics.',
          },
          format: {
            type: 'string',
            enum: [...MUSIC_GEN_FORMATS],
            description: '"mp3" (default) or "mp4" (with cover art).',
          },
          include_cover: {
            type: 'boolean',
            description: 'Also download 1024x1024 album cover art.',
          },
          output_path: {
            type: 'string',
            description: 'Optional local path for MP3/MP4 (default: temp dir).',
          },
          cover_output_path: {
            type: 'string',
            description: 'Optional local path for cover art (implies include_cover: true).',
          },
        },
      },
    },
    {
      name: 'gemini_generate_video',
      description: 'Generate a 16:9/9:16 MP4 video or animated GIF via Veo (optional reference images; AI Plus/Pro/Ultra; auto-deleted after completion).',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['prompt'],
        properties: {
          prompt: {
            type: 'string',
            description: 'Scene, motion, camera, lighting, or audio description.',
          },
          aspect_ratio: {
            type: 'string',
            enum: [...VIDEO_GEN_ASPECT_RATIOS],
            description: '"16:9" (default) or "9:16".',
          },
          format: {
            type: 'string',
            enum: [...VIDEO_GEN_FORMATS],
            description: '"mp4" (default, video with audio) or "gif" (animated GIF).',
          },
          images: attachmentArraySchema(
            MAX_VIDEO_GEN_REFERENCE_IMAGES,
            `Optional reference images for image-to-video (max ${String(MAX_VIDEO_GEN_REFERENCE_IMAGES)}).`,
            imageItemProperties,
          ),
          include_thumbnail: {
            type: 'boolean',
            description: 'Also download the video thumbnail image.',
          },
          output_path: {
            type: 'string',
            description: 'Optional local path for MP4/GIF (default: temp dir).',
          },
          thumbnail_output_path: {
            type: 'string',
            description: 'Optional local path for thumbnail (implies include_thumbnail: true).',
          },
        },
      },
    },
  ]);
}
