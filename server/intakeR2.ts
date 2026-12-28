import { S3Client } from '@aws-sdk/client-s3';

let client: S3Client | undefined;

export function intakeEnabled() {
  return process.env.ARCHIVIST_INTAKE_ENABLED === 'true'
    && Boolean(process.env.INTAKE_R2_BUCKET && process.env.INTAKE_R2_ACCOUNT_ID
      && process.env.INTAKE_R2_ACCESS_KEY_ID && process.env.INTAKE_R2_SECRET_ACCESS_KEY)
    && process.env.INTAKE_R2_BUCKET !== process.env.R2_BUCKET_NAME;
}

export function intakeR2() {
  if (!intakeEnabled()) throw new Error('INTAKE_UNAVAILABLE');
  const bucket = process.env.INTAKE_R2_BUCKET!;
  client ??= new S3Client({
    region: 'auto',
    endpoint: 'https://' + process.env.INTAKE_R2_ACCOUNT_ID + '.r2.cloudflarestorage.com',
    credentials: {
      accessKeyId: process.env.INTAKE_R2_ACCESS_KEY_ID!,
      secretAccessKey: process.env.INTAKE_R2_SECRET_ACCESS_KEY!,
    },
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
    maxAttempts: 3,
  });
  return { client, bucket };
}
