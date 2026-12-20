import * as z from 'zod';

export const modelRuntimeInput=z.strictObject({
  defaultOutput:z.int().min(1).max(128).nullable(),
  heartbeatSeconds:z.int().min(1).max(20).nullable(),
  adapter:z.enum(['inherit','openai','deepseek']),
  tokenField:z.enum(['inherit','max_tokens','max_completion_tokens']),
  reasoning:z.enum(['inherit','none','low','medium','high']),
  parameters:z.strictObject({
    temperature:z.number().min(0).max(2).optional(),
    top_p:z.number().min(0).max(1).optional(),
    presence_penalty:z.number().min(-2).max(2).optional(),
    frequency_penalty:z.number().min(-2).max(2).optional(),
    seed:z.int().min(-2147483648).max(2147483647).optional(),
  }),
}).refine(value=>(value.adapter!=='inherit'||value.reasoning==='inherit')&&
  (value.adapter!=='deepseek'||value.reasoning!=='medium'));

export type ModelRuntime=z.infer<typeof modelRuntimeInput>;
export const modelRuntimeDefaults:ModelRuntime={
  defaultOutput:null,heartbeatSeconds:null,adapter:'inherit',tokenField:'inherit',reasoning:'inherit',parameters:{}
};
