import type { NextConfig } from 'next';

const config: NextConfig = {
  serverExternalPackages: ['pg','undici'],
  poweredByHeader: false,
  devIndicators: false,
  agentRules: false,
};

export default config;
