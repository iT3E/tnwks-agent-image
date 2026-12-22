// The session of the encrypt-only seal role (contracts C3 and C4).
//
// NOT TESTED: the role and its session Secret do not exist yet. This file is
// the one place that knows the form of the session. Today it is the path of an
// AWS shared credentials file that only the Gateway container mounts. A target
// with a KMS recipient and no session fails: a file never loses a recipient.
import { SealError } from "./lib.js";

export function kmsSession(config) {
  return {
    // The environment that sops needs to encrypt to these KMS keys.
    async env(keys) {
      if (keys.length === 0) return {};
      if (!config?.kms) throw new SealError("kms-session-missing");
      return { AWS_SHARED_CREDENTIALS_FILE: config.kms.credentialsFile, AWS_EC2_METADATA_DISABLED: "true" };
    },
  };
}
