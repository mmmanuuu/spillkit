export type {
  CreateSurfaceOptions,
  Effect,
  EffectStage,
  Mask,
  MaskRadii,
  MaskSyncContext,
  MaskUniforms,
  Shader,
  Surface,
  UniformMap,
  UniformValue,
} from './types';

export { createSurface } from './createSurface';
export { domainWarp } from './shaders/domainWarp';
export type { DomainWarpOptions } from './shaders/domainWarp';
export { ocean } from './shaders/ocean';
export type { OceanOptions } from './shaders/ocean';
export { masks, cssRoundedRect } from './masks/cssRoundedRect';
export { effects, edgeBulge } from './effects/edgeBulge';
export type { EdgeBulgeOptions } from './effects/edgeBulge';

import { domainWarp } from './shaders/domainWarp';
import { ocean } from './shaders/ocean';

export const shaders = {
  domainWarp,
  ocean,
};
