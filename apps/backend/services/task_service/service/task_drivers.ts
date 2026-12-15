/** Native task endpoints and supported models are fixed at build time. */
export interface TaskDriver {
  readonly key: string;
  readonly models: readonly string[];
  readonly routes: readonly {
    method: 'POST' | 'GET';
    path: string;
    action: string;
  }[];
}
const drivers: readonly TaskDriver[] = [
  {
    key: 'sora',
    models: ['sora-2', 'sora-2-pro', 'sora'],
    routes: [
      {method: 'POST', path: '/sora/v1/videos', action: 'generate'},
      {method: 'GET', path: '/sora/v1/videos/:task_id', action: 'query'},
    ],
  },
  {
    key: 'kling',
    models: ['kling-v1', 'kling-v1-6', 'kling-v2-master'],
    routes: [
      {
        method: 'POST',
        path: '/kling/v1/videos/text2video',
        action: 'text2video',
      },
      {
        method: 'POST',
        path: '/kling/v1/videos/image2video',
        action: 'image2video',
      },
      {method: 'GET', path: '/kling/v1/videos/:task_id', action: 'query'},
    ],
  },
  {
    key: 'vidu',
    models: ['vidu-2.0', 'vidu-q1'],
    routes: [
      {method: 'POST', path: '/vidu/ent/v2/text2video', action: 'text2video'},
      {
        method: 'GET',
        path: '/vidu/ent/v2/tasks/:task_id/creations',
        action: 'query',
      },
    ],
  },
  {
    key: 'sunoapi',
    models: ['chirp-v3-5', 'chirp-v4'],
    routes: [
      {method: 'POST', path: '/suno/submit/music', action: 'music'},
      {method: 'POST', path: '/suno/submit/lyrics', action: 'lyrics'},
      {method: 'GET', path: '/suno/fetch/:task_id', action: 'query'},
    ],
  },
  {
    key: 'alibaba',
    models: ['wan2.1-t2v-turbo', 'wan2.1-t2v-plus'],
    routes: [
      {
        method: 'POST',
        path: '/ali/api/v1/services/aigc/video-generation/video-synthesis',
        action: 'generate',
      },
      {method: 'GET', path: '/ali/api/v1/tasks/:task_id', action: 'query'},
    ],
  },
  {
    key: 'doubao',
    models: ['doubao-seedance-1-0-pro', 'doubao-seaweed'],
    routes: [
      {method: 'POST', path: '/contents/generations/tasks', action: 'generate'},
      {
        method: 'GET',
        path: '/contents/generations/tasks/:task_id',
        action: 'query',
      },
    ],
  },
  {
    key: 'google',
    models: ['veo-2.0-generate-001', 'veo-3.0-generate-preview'],
    routes: [
      {method: 'POST', path: '/google/operations/generate', action: 'generate'},
      {method: 'GET', path: '/google/operations/:task_id', action: 'query'},
    ],
  },
  {
    key: 'hailuo',
    models: ['video-01', 'T2V-01-Director', 'I2V-01-live'],
    routes: [
      {method: 'POST', path: '/v1/video_generation', action: 'generate'},
      {method: 'GET', path: '/v1/query/video_generation', action: 'query'},
    ],
  },
  {
    key: 'jimeng',
    models: ['jimeng-video-3.0', 'jimeng-image-3.0'],
    routes: [
      {method: 'POST', path: '/jimeng/v1/generate', action: 'generate'},
      {method: 'GET', path: '/jimeng/v1/tasks/:task_id', action: 'query'},
    ],
  },
  {
    key: 'vertex-ai',
    models: ['veo-3.1', 'veo-3.1-fast-generate', 'veo-3.1-generate'],
    routes: [
      {
        method: 'POST',
        path: '/vertex-ai/predictLongRunning',
        action: 'generate',
      },
      {method: 'GET', path: '/vertex-ai/operations/:task_id', action: 'query'},
    ],
  },
  {
    key: 'xai',
    models: ['grok-2-aurora-async'],
    routes: [
      {method: 'POST', path: '/v1/generations', action: 'generate'},
      {method: 'GET', path: '/v1/generations/:task_id', action: 'query'},
    ],
  },
  {
    key: 'openai_responses',
    models: ['o3-deep-research', 'o4-mini-deep-research'],
    routes: [],
  },
  {
    key: 'openai_image',
    models: [],
    routes: [],
  },
];

export const TASK_DRIVERS = new Map(
  drivers.map((driver) => [driver.key, driver]),
);
export const TASK_DRIVERS_BY_MODEL = new Map(
  drivers.flatMap((driver) =>
    driver.models.map((model) => [model, driver] as const),
  ),
);

function compileExpressLikePath(pathPattern: string): {
  regex: RegExp;
  paramNames: string[];
} {
  const paramNames: string[] = [];
  const escaped = pathPattern
    .split('/')
    .map((seg) => {
      if (seg.startsWith(':') && seg.length > 1) {
        paramNames.push(seg.slice(1));
        return '([^/]+)';
      }
      return seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    })
    .join('/');
  return {
    regex: new RegExp(`^${escaped}\\/?$`),
    paramNames,
  };
}

export const TASK_ROUTES = drivers.flatMap((driver) =>
  driver.routes.flatMap((route) => {
    // Keep both canonical and driver-prefixed paths for unprefixed provider APIs.
    const prefix =
      driver.key === 'alibaba'
        ? 'ali'
        : driver.key === 'sunoapi'
          ? 'suno'
          : driver.key;
    const paths = route.path.startsWith('/' + prefix + '/')
      ? [route.path]
      : [route.path, '/' + driver.key + route.path];
    return paths.map((path) => ({
      ...compileExpressLikePath(path),
      driverKey: driver.key,
      method: route.method,
      action: route.action,
    }));
  }),
);
