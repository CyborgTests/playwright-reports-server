import type { FastifyRequest, FastifySchema, FastifySchemaCompiler } from 'fastify';
import type { z } from 'zod';

export class ValidationError extends Error {
  constructor(
    message: string,
    public details?: unknown
  ) {
    super(message);
    this.name = 'ValidationError';
  }
}

export function zodErrorResponse(error: z.ZodError): {
  success: false;
  error: string;
  issues: Array<{ field: string; message: string }>;
} {
  const issues = error.issues.map((issue) => ({
    field: issue.path.join('.'),
    message: issue.message,
  }));
  return {
    success: false,
    error: issues.map((i) => (i.field ? `${i.field}: ${i.message}` : i.message)).join('; '),
    issues,
  };
}

export function validationErrorDetails(
  validationError: FastifyRequest['validationError']
): Array<{ field: string; message: string }> {
  const issues = validationError?.validation as
    | Array<{ instancePath?: string; message?: string }>
    | undefined;
  return (issues ?? []).map((issue) => ({
    field: (issue.instancePath ?? '').split('/').filter(Boolean).join('.'),
    message: issue.message ?? 'Invalid value',
  }));
}

/**
 * Validator compiler for routes that stream multipart bodies with `request.parts()`.
 * `request.body` is never populated there, so the body schema only documents the
 * form and the handler checks the parts itself.
 */
export const skipStreamedBodyValidation: FastifySchemaCompiler<FastifySchema> = () => () => true;

export function validateSchema<T extends z.ZodType>(schema: T, data: unknown): z.infer<T> {
  const result = schema.safeParse(data);
  if (!result.success) {
    const errorMessages = result.error.issues.map((err) => ({
      field: err.path.join('.'),
      message: err.message,
    }));
    throw new ValidationError('Validation failed', errorMessages);
  }
  return result.data;
}
