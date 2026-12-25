import { z } from "zod";

/** 一个对话交给内置模型时的上下文用量（token，估算值）。 */
export const ContextUsageSchema = z.object({
  used: z.number().int().nonnegative(),
  window: z.number().int().positive(),
  /** 模型档案没填窗口，`window` 是默认值。 */
  assumed: z.boolean(),
  /** 用到这么多时自动压缩较早的内容。 */
  compressAt: z.number().int().nonnegative(),
  /** 较早的对话已压缩成的摘要；没压缩过是 null。 */
  summary: z.string().nullable(),
});
export type ContextUsage = z.infer<typeof ContextUsageSchema>;
