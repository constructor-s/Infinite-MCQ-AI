import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import { curriculumVersion, crosswalkVersion } from "../data/curriculum.js";
import { blueprint, PROMPT_VERSION } from "../lib/blueprint.js";
import { generateQuestionRequestSchema } from "../lib/contracts.js";
import { GenerationError, generationStepSchema } from "./questionGeneration.js";

const continuationStateSchema = z.object({
  generationId: z.uuid(),
  input: generateQuestionRequestSchema,
  checkpoint: generationStepSchema
});
type ContinuationState = z.infer<typeof continuationStateSchema>;

const context = Buffer.from(JSON.stringify(["iworld-question-continuation", 1, PROMPT_VERSION,
  blueprint.version, curriculumVersion, crosswalkVersion]));

function encryptionKey(apiKey: string) {
  return createHash("sha256").update(context).update("\0").update(apiKey).digest();
}

export function sealContinuation(state: ContinuationState, apiKey: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", encryptionKey(apiKey), iv);
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(state), "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString("base64url");
}

export function openContinuation(token: string, apiKey: string): ContinuationState {
  try {
    const data = Buffer.from(token, "base64url");
    const decipher = createDecipheriv("aes-256-gcm", encryptionKey(apiKey), data.subarray(0, 12));
    decipher.setAuthTag(data.subarray(12, 28));
    const plain = Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]);
    return continuationStateSchema.parse(JSON.parse(plain.toString("utf8")));
  } catch {
    throw new GenerationError("INVALID_CONTINUATION", "The saved generation cannot be resumed", 409);
  }
}
