// MCP tool catalog definitions (input: feature flags + model list; output: frozen tool definitions).
import { MODEL_SPECS } from '../openai-contract.ts';
import { IMAGE_GEN_ASPECT_RATIOS, MAX_IMAGE_GEN_REFERENCE_IMAGES } from './native-image-generation.ts';
import { MUSIC_GEN_FORMATS } from './native-music-generation.ts';
import { MAX_VIDEO_GEN_REFERENCE_IMAGES, VIDEO_GEN_ASPECT_RATIOS, VIDEO_GEN_FORMATS } from './native-video-generation.ts';

export const SUPPORTED_MCP_PROTOCOL_VERSIONS = Object.freeze([
  '2025-11-25',
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
]);
export const DEFAULT_MCP_PROTOCOL_VERSION = SUPPORTED_MCP_PROTOCOL_VERSIONS[0];
export const MAX_MCP_TOOL_IMAGES = 16;

export const MCP_THINKING_LEVEL_MAP = Object.freeze({
  off: 0,
  none: 0,
  minimal: 0,
  low: 1,
  medium: 2,
  high: 2,
  xhigh: 2,
});

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  _meta?: unknown;
  [key: string]: unknown;
}

export interface McpToolDefinitionsOptions {
  allowLocalImagePaths?: boolean | undefined;
  allowOutputPath?: boolean | undefined;
  models?: readonly string[] | undefined;
  includeYoutube?: boolean | undefined;
}

export const MCP_THINKING_LEVELS: Readonly<Record<string, number>> = MCP_THINKING_LEVEL_MAP;

export function buildMcpToolDefinitions({ allowLocalImagePaths = false, allowOutputPath = false, models = Object.keys(MODEL_SPECS), includeYoutube = false }: McpToolDefinitionsOptions = {}): ReadonlyArray<McpToolDefinition> {
  const imageItemProperties = {
    url: {
      type: 'string',
      description: 'data:image/(png|jpeg|webp|gif);base64,... URL.',
    },
    ...(allowLocalImagePaths
      ? {
          path: {
            type: 'string',
            description: 'Local PNG/JPEG/WebP/GIF path (max 20 MiB).',
          },
        }
      : {}),
  };

  const documentItemProperties = {
    url: {
      type: 'string',
      description: 'data:application/pdf;base64,... URL.',
    },
    ...(allowLocalImagePaths
      ? {
          path: {
            type: 'string',
            description: 'Local PDF path (max 20 MiB).',
          },
        }
      : {}),
  };

  return Object.freeze([
    {
      name: 'ask_gemini',
      description: 'Ask Gemini (512k Neon/Carbon/Hydrogen, Flash Lite, or Auto) for review, long-context, PDF, or image analysis.',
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
              'Model ID (omit to use default): gemini-neon (512k), gemini-carbon (Pro/Ultra, 512k), gemini-hydrogen (fast, 512k), gemini-flash-lite (128k)' +
              (models.includes('gemini-auto') ? ', gemini-auto (Free/dynamic).' : '.'),
          },
          thinking_level: {
            oneOf: [
              { type: 'integer', minimum: 0, maximum: 2 },
              { type: 'string', enum: ['off', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh'] },
            ],
            description: 'Thinking depth: 0/off/minimal, 1/low, 2/medium/high (default: 2).',
          },
          images: {
            type: 'array',
            maxItems: MAX_MCP_TOOL_IMAGES,
            description: allowLocalImagePaths
              ? 'Optional PNG/JPEG/WebP/GIF files or data URLs (max 16 combined with documents).'
              : 'Optional inline data:image/... URLs (max 16 combined with documents).',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: imageItemProperties,
            },
          },
          documents: {
            type: 'array',
            maxItems: MAX_MCP_TOOL_IMAGES,
            description: allowLocalImagePaths
              ? 'Optional PDF files or data:application/pdf;base64,... URLs (max 16 combined with images).'
              : 'Optional inline data:application/pdf;base64,... URLs (max 16 combined with images).',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: documentItemProperties,
            },
          },
        },
      },
    },
    {
      name: 'gemini_search',
      description: 'Google Search-grounded query via Gemini Hydrogen with verified source citations.',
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
                  enum: ['gemini-hydrogen', 'gemini-neon'],
                  description: 'gemini-hydrogen (default) or gemini-neon (thinking 2).',
                },
                thinking_level: {
                  oneOf: [
                    { type: 'integer', minimum: 0, maximum: 2 },
                    { type: 'string', enum: ['off', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh'] },
                  ],
                  description: '0..2 on gemini-hydrogen (default: 1), or 2 on gemini-neon.',
                },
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
          images: {
            type: 'array',
            maxItems: MAX_IMAGE_GEN_REFERENCE_IMAGES,
            description: allowLocalImagePaths
              ? `Optional reference images for editing (max ${String(MAX_IMAGE_GEN_REFERENCE_IMAGES)}).`
              : `Optional inline reference data:image/... URLs (max ${String(MAX_IMAGE_GEN_REFERENCE_IMAGES)}).`,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: imageItemProperties,
            },
          },
          ...(allowOutputPath
            ? {
                output_path: {
                  type: 'string',
                  description: 'Optional local path to save the image (default: temp dir).',
                },
              }
            : {}),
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
          ...(allowOutputPath
            ? {
                output_path: {
                  type: 'string',
                  description: 'Optional local path for MP3/MP4 (default: temp dir).',
                },
                cover_output_path: {
                  type: 'string',
                  description: 'Optional local path for cover art (implies include_cover: true).',
                },
              }
            : {}),
        },
      },
    },
    {
      name: 'gemini_generate_video',
      description: allowOutputPath
        ? 'Generate a 16:9/9:16 MP4 video or animated GIF via Veo (optional reference images; AI Plus/Pro/Ultra; non-temporary chat with best-effort cleanup).'
        : 'Generate a 16:9/9:16 MP4 video or animated GIF via Veo (optional reference images; AI Plus/Pro/Ultra; non-temporary chat with best-effort cleanup; HTTP /mcp 5.5 MiB inline cap).',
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
          images: {
            type: 'array',
            maxItems: MAX_VIDEO_GEN_REFERENCE_IMAGES,
            description: allowLocalImagePaths
              ? `Optional reference images for image-to-video (max ${String(MAX_VIDEO_GEN_REFERENCE_IMAGES)}).`
              : `Optional inline reference data:image/... URLs for image-to-video (max ${String(MAX_VIDEO_GEN_REFERENCE_IMAGES)}).`,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: imageItemProperties,
            },
          },
          include_thumbnail: {
            type: 'boolean',
            description: 'Also download the video thumbnail image.',
          },
          ...(allowOutputPath
            ? {
                output_path: {
                  type: 'string',
                  description: 'Optional local path for MP4/GIF (default: temp dir).',
                },
                thumbnail_output_path: {
                  type: 'string',
                  description: 'Optional local path for thumbnail (implies include_thumbnail: true).',
                },
              }
            : {}),
        },
      },
    },
    {
      name: 'gemini_quota',
      description: 'Check Gemini account availability, tier, and quota windows.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {},
      },
    },
  ]);
}
