import {
  BracesRegular,
  CodeRegular,
  EyeOffRegular,
  FilterRegular,
  ImageRegular,
  ShieldCheckmarkRegular,
  SparkleRegular,
} from '@gamecrafters/base-ui-icons';

export interface ConfigFieldSchema {
  type: 'string' | 'number' | 'boolean' | 'array' | 'object';
  format?: string;
  default?: unknown;
  description: string;
}

export interface RuleDefinition {
  key: string;
  name: string;
  description: string;
  stages: string[];
  configSchema: Record<string, ConfigFieldSchema>;
}

export interface RuleInstance {
  id: string;
  pluginKey: string;
  name?: string;
  enabled: boolean;
  optional?: boolean;
  scope?: 'global' | 'channel';
  channelIds?: number[];
  config?: Record<string, unknown>;
}

const builtIns: Record<
  string,
  {
    icon: typeof CodeRegular;
    labelKey: string;
    description: string;
  }
> = {
  'request-filter': {
    icon: FilterRegular,
    labelKey: 'Keyword filter',
    description:
      'Block or mask text that matches keywords or regular expressions.',
  },
  'content-moderation': {
    icon: ShieldCheckmarkRegular,
    labelKey: 'Content moderation',
    description: 'Send requests and replies to an external moderation service.',
  },
  'request-redact': {
    icon: EyeOffRegular,
    labelKey: 'Sensitive data redaction',
    description:
      'Hide API keys, email addresses, ID numbers, card numbers and phone numbers.',
  },
  'auto-reasoning': {
    icon: SparkleRegular,
    labelKey: 'Automatic reasoning effort',
    description:
      'Increase reasoning effort when a prompt contains specific keywords.',
  },
  'image-compress': {
    icon: ImageRegular,
    labelKey: 'Image compression',
    description:
      'Resize images and adjust their format and quality before forwarding.',
  },
  'param-override': {
    icon: BracesRegular,
    labelKey: 'Parameter overrides',
    description:
      'Modify request parameters and HTTP headers before forwarding.',
  },
};

export function ruleInfo(rule: RuleDefinition) {
  return (
    builtIns[rule.key] ?? {
      icon: CodeRegular,
      labelKey: rule.name,
      description: rule.description,
    }
  );
}

export const stageLabels: Record<string, string> = {
  ingress: 'Incoming request',
  late_ingress: 'After channel selection',
  request: 'Request preparation',
  outbound: 'Before forwarding',
  egress: 'Egress',
  reply: 'Model reply',
};
