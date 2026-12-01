export interface S3StaticCredentials {
  accessKeyId: string;
  secretAccessKey: string;
}

/**
 * Resolves the static credentials configured through S3_ACCESS_KEY / S3_SECRET_KEY.
 *
 * - Both set: returns them, and callers pass them to the SDK explicitly.
 * - Neither set: returns `undefined`. Callers must then leave `credentials` out
 *   of the client config so the AWS SDK default provider chain resolves them
 *   (environment variables, web identity / IRSA, EKS Pod Identity and ECS task
 *   roles, EC2 instance profiles, shared config/SSO).
 * - Only one set: throws, because that is almost certainly a typo and falling
 *   back to the chain would hide it.
 *
 * Empty strings count as unset, so `S3_ACCESS_KEY=` in an env file behaves the
 * same as leaving the variable out.
 */
export function resolveStaticS3Credentials(
  accessKey?: string,
  secretKey?: string
): S3StaticCredentials | undefined {
  if (accessKey && secretKey) {
    return { accessKeyId: accessKey, secretAccessKey: secretKey };
  }

  if (accessKey) {
    throw new Error(
      'S3_SECRET_KEY is required when S3_ACCESS_KEY is set (leave both unset to use the AWS default credential chain)'
    );
  }

  if (secretKey) {
    throw new Error(
      'S3_ACCESS_KEY is required when S3_SECRET_KEY is set (leave both unset to use the AWS default credential chain)'
    );
  }

  return undefined;
}

// s3.amazonaws.com, s3.<region>.amazonaws.com, s3-<region>.amazonaws.com and
// the .com.cn variants. Dual-stack and FIPS hosts carry an extra label and
// deliberately do not match: those are explicit choices we must not drop.
const AWS_S3_HOST = /^s3(?:[.-][a-z0-9-]+)?\.amazonaws\.com(?:\.cn)?$/i;

/**
 * True when `endpoint` is the standard AWS S3 endpoint (on its default port),
 * meaning the SDK would pick the same one on its own from the region.
 */
export function isAwsS3Endpoint(endpoint: string): boolean {
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(endpoint) ? endpoint : `https://${endpoint}`;

  try {
    const url = new URL(withScheme);
    return url.port === '' && AWS_S3_HOST.test(url.hostname);
  } catch {
    return false;
  }
}
