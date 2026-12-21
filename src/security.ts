/** Local-only guard for the data we send to TypeSafe (not a general secret vault). */
const SECRET_FIELD = /(?:^|[_-])(?:password|passwd|secret|token|credentials?|cookie|set[_-]?cookie|api[_-]?key|private[_-]?key|authorization|(?:auth|access|refresh|session|bearer)[_-]?token|client[_-]?secret|(?:database|db)[_-]?password)(?:$|[_-])/i;
const SECRET_ENV = /(?:^|[_-])(?:key|pat|credentials?)(?:$|[_-])/i;
const SENSITIVE_FILE = /^(?:\.env(?:\..+)?|\.envrc|.*\.env|\.npmrc|\.pypirc|\.netrc|\.git-credentials|credentials(?:\..+)?|secrets?(?:\..+)?|id_(?:rsa|dsa|ecdsa|ed25519)|.*(?:service[-_]?account|credentials)[-_]?.*\.json|.*\.(?:pem|key|p12|pfx))$/i;

export function isSensitivePath(path: string): boolean {
	const normalized = path.replace(/\\/g, "/");
	if (/(?:^|\/)(?:\.docker\/config\.json|\.kube\/config)(?:[#?\s\]]|$)/i.test(normalized)) return true;
	const basename = (normalized.split("/").pop() ?? "").replace(/^[\[{(]+/, "").replace(/[:#?].*$/, "").replace(/[\])}]+$/, "");
	return SENSITIVE_FILE.test(basename);
}

/** Recognize paths in read/write tool arguments and common shell command arguments. */
export function isSensitiveToolInput(input: unknown): boolean {
	if (typeof input === "string") return input.split(/[\s\"'=:;,]+/).some(isSensitivePath);
	if (!input || typeof input !== "object") return false;
	if (Array.isArray(input)) return input.some(isSensitiveToolInput);
	return Object.entries(input).some(([key, value]) =>
		/^(?:path|paths|file(?:_?path)?|filename|notebook_?path|uri|patch|diff|command|input|args|arguments|parameters|files|edits)$/i.test(key) &&
		isSensitiveToolInput(value),
	);
}

/** Git excludes contents at the source; filename-only status/stat metadata remains useful. */
export const SAFE_GIT_PATHS = [
	".",
	... [".env", ".env.*", ".envrc", "*.env", ".npmrc", ".pypirc", ".netrc", ".git-credentials", "credentials", "credentials.*", "secret", "secret.*", "secrets", "secrets.*", "id_rsa", "id_dsa", "id_ecdsa", "id_ed25519", "*service-account*.json", "*service_account*.json", "*credentials*.json", ".docker/config.json", ".kube/config", "*.pem", "*.key", "*.p12", "*.pfx"].map((name) => `:(exclude,glob,icase)**/${name}`),
];

function knownSecrets(): string[] {
	return Object.entries(process.env)
		.filter(([key, value]) => (SECRET_FIELD.test(key) || SECRET_ENV.test(key)) && typeof value === "string" && value.length >= 4)
		.map(([, value]) => value!)
		.sort((a, b) => b.length - a.length);
}

/** Capture current environment credentials once per synchronous redaction operation. */
export class RedactionContext {
	#secrets = knownSecrets();

	sameAs(other: RedactionContext): boolean {
		return this.#secrets.length === other.#secrets.length &&
			this.#secrets.every((secret, index) => secret === other.#secrets[index]);
	}

	text(text: string): string {
		let safe = text;
		for (const value of this.#secrets) safe = safe.replaceAll(value, "[REDACTED]");
		return safe
			.replace(/-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/g, "[REDACTED]")
			.replace(/\b(?:gh[pousr]_|github_pat_|sk-|AKIA)[A-Za-z0-9_\-]{12,}\b/g, "[REDACTED]")
			.replace(/\b((?:Set-)?Cookie\s*:\s*)[^\r\n]+/gi, "$1[REDACTED]")
			.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi, "$1 [REDACTED]")
			// Scan URL delimiters first, not every word boundary in a potentially long scheme.
			.replace(/:\/\/([^\s/@:]+:)[^\s/@]+@/g, (match, user: string, offset: number, input: string) => {
				for (let i = offset - 1; i >= 0 && /[a-z0-9+.-]/i.test(input[i]!); i--) {
					if (/[a-z]/i.test(input[i]!) && (i === 0 || !/[a-z0-9_]/i.test(input[i - 1]!))) {
						return `://${user}[REDACTED]@`;
					}
				}
				return match;
			})
			.replace(/((?:["']?(?:api[_-]?key|password|passwd|secret|token|credentials?|cookie|set[_-]?cookie|authorization|client[_-]?secret|(?:auth|access|refresh|session|bearer)[_-]?token|(?:database|db)[_-]?password)["']?)\s*[:=]\s*)(["'])(?:\\[\s\S]|(?!\2)[^\\])*\2/gi, "$1$2[REDACTED]$2")
			.replace(/((?:["']?(?:api[_-]?key|password|passwd|secret|token|credentials?|cookie|set[_-]?cookie|authorization|client[_-]?secret|(?:auth|access|refresh|session|bearer)[_-]?token|(?:database|db)[_-]?password)["']?)\s*[:=]\s*)([^\s"',;}]+)/gi, "$1[REDACTED]");
	}

	/** Also handles manual JSON state/questions, whose credential-bearing keys may be nested. */
	value(value: unknown, key = ""): unknown {
		if (SECRET_FIELD.test(key)) return "[REDACTED]";
		if (typeof value === "string") return this.text(value);
		if (Array.isArray(value)) return value.map((item) => this.value(item));
		if (value && typeof value === "object") {
			const out: Record<string, unknown> = {};
			for (const [name, item] of Object.entries(value)) out[this.text(name)] = this.value(item, name);
			return out;
		}
		return value;
	}

	/** Question IDs and choice labels are schema, not secret-bearing state fields. */
	questions(value: unknown): unknown {
		if (typeof value === "string") return this.text(value);
		if (Array.isArray(value)) return value.map((item) => this.questions(item));
		if (value && typeof value === "object") {
			const out: Record<string, unknown> = {};
			for (const [key, item] of Object.entries(value)) out[this.text(key)] = this.questions(item);
			return out;
		}
		return value;
	}
}

export function redactText(text: string): string {
	return new RedactionContext().text(text);
}

export function redactValue(value: unknown, key = ""): unknown {
	return new RedactionContext().value(value, key);
}

export function redactQuestions(value: unknown): unknown {
	return new RedactionContext().questions(value);
}
