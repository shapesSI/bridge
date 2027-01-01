"use strict";

// What an agent writes can reach everybody in a chat: its words, its steps in a
// few words, its answer and its errors. They leave this computer without
// passwords, keys, tokens, sign-in links with a code in them and private keys,
// and with the home folder as "~".
//
// A secret is found by how it looks, or by the name in front of it. One in an
// ordinary sentence, with no sign that it is one, can't be found. File names,
// commit ids, e-mail addresses and people's names stay: the work can't be
// followed without them.
//
// Clean the whole text first and shorten it afterwards: half a key no longer
// looks like one. The patterns run over up to 64 KB of text, so every
// repetition in them has a limit or a fixed place to start.

const os = require("node:os");

const GONE = "[redacted]";

// --- What a value looks like ----------------------------------------------------

// Said about a password or a key, and never one itself.
const ORDINARY = new Set(("a an and any are as at await be been both but by can does for from has have if in into is it its may must no not of off on once "
  + "only or per set should so that the then there these this to unless until use used uses using was were when where which will with without your "
  + "absent added argument auth authentication authorization available based blank boolean bytes cached change changed changes check checked column "
  + "configured correct created default defined deleted different disabled empty enabled encrypted env error example exists expired expires fails "
  + "false field file filled flag found generated generation handling hash hashed hashes hashing here hidden incorrect input int invalid issue "
  + "issued length login longer loaded manager matches min mismatch missing name needed needs never new nil none null number old option optional "
  + "param parameter parsing passed policy present prompt protected provided random read rejected removed required reset rotated rotation same saved sent "
  + "shared shorter still storage stored str string strong temporary text too true type undefined unchanged unique unknown unset updated valid "
  + "validation value variable verified weak working wrong yes "
  + "argon2 argon2id base64 bcrypt md5 oauth2 pbkdf2 scrypt sha1 sha256 sha384 sha512 utf8").split(" "));
const STANDS_FOR_ONE = /^(?:\[redacted\]|[*•.xX_-]{3,}$|<|\$\{?[A-Z_][A-Z0-9_]*\}?$|\$?\{\{|\$\(|%\w+%$|process\.env|import\.meta|os\.(?:environ|getenv)|env[.[(]|getenv|secrets?\.|config\.|settings\.|your[-_ ])/;
const bare = (value) => value.replace(/^["'`*([{]+|["'`*)\]},;:.!?|]+$/g, "");
const plain = (value) => /^[\p{L}'’-]+$/u.test(value);
// A letter and a digit, or one of the signs people put into passwords.
const mixed = (value) => value.length >= 4 && (/\p{L}/u.test(value) ? /[\d!@#$%^&*?+=~]/.test(value) : /^\d{4,}$|[!@#$%^&*?~]/.test(value));
// Letters and digits change places as they do in no word, file name or version.
const random = (value) => value.length >= 16 && /^[\w+/=.~%-]+$/.test(value) && (value.match(/[A-Za-z](?=\d)|\d(?=[A-Za-z])/g) || []).length >= 3;
const A_FILE = /\/|\.[A-Za-z]\w{0,7}$/;
const isWord = (value) => ORDINARY.has(value.toLowerCase());
// Part of a program: "req.body.password", "getPassword()", "Optional[str]".
const CODE = /^(?:(?:req|res|request|response|process|props|this|self|options|opts|config|settings|env|data|body|form|state|ctx|context|args|params|user|input|credentials?|account|values?|payload|event|row|record|result)(?:\??\.[A-Za-z_$][\w$]*)+|[A-Za-z_$][A-Za-z_$.]*\(\S*|(?:Optional|Promise|Array|List|Record|Partial)[[<].*)$/;
const secret = (value, { strict = false } = {}) => {
  const text = bare(value);
  if (text.length < 4 || /^\W*redacted\W*$/.test(value) || STANDS_FOR_ONE.test(text) || isWord(text)) return false;
  if (!/^["'`]/.test(value) && (CODE.test(value.replace(/[;,]+$/, "")) || strict && value.includes("]("))) return false;
  return strict ? mixed(text) : true;
};
// "this.apiKey = apiKey", "private key: ~/.ssh/id_ed25519", "$(pwd):/app", "[api-token]: #token"
const letters = (text) => text.toLowerCase().replace(/[^\p{L}\d]/gu, "");
function ordinary(name, value) {
  const text = bare(value), place = /^(?:~|\.{0,2})\/[\w./ -]*$/.test(text) || /^[\w.-]+\/[\w./-]+\.[a-z]{2,5}$/.test(text);
  return text.length < 40 && letters(text).length > 0 && letters(name).endsWith(letters(text))
    || /^#[a-z-]+$/.test(text) || place && !random(text) && (/(?:key|token|secret|credentials?)\W*$/i.test(name) || /(?:^|[^a-z])pwd\W*$/i.test(name));
}
const taken = (name, value, options) => secret(value, options) && !ordinary(name, value);
// A quoted value goes whole; any other goes without the punctuation that follows it.
const hide = (value) => {
  const quote = /^(["'`])[\s\S]*\1$/.exec(value)?.[1];
  if (quote && value.length > 1) return quote + GONE + quote;
  const [, open, tail] = /^([*"'`]*)[\s\S]*?([*"'`)\]},;:.!?|]*)$/.exec(value);
  return open + GONE + tail;
};

// --- Names in front of a secret --------------------------------------------------

const PASSWORD = "(?:pass(?:word|wd|phrase|code|wort)s?|pwd|kennwort|contraseña|mot de passe|密码|パスワード|비밀번호|пароль)";
const A_PASSWORD = new RegExp(PASSWORD, "iu");
const KEY = "(?:(?:api|access|secret|private|signing|encryption|master|license|client|account|auth|session|webhook|shared|storage|service[_ -]?role|admin)"
  + "[_ -]?(?:key|secret|token|password)|(?:access|refresh|id|auth|bearer|session|bot|deploy|registry|personal[_ -]access|csrf)[_ -]?token|client[_ -]?secret|secret|(?:wi-?fi|wlan|network|pre-?shared)[ _-]?key|psk|_auth(?:token)?)";
const WHICH = "(?:[_-]?(?:\\d{1,3}|prod|production|dev|test|staging|live|old|new|main))?";
const QUOTED = "\"(?:[^\"\\\\\\r\\n]|\\\\.){1,300}\"|'(?:[^'\\\\\\r\\n]|\\\\.){1,300}'|`[^`\\r\\n]{1,300}`";
const JOINED = "(?:[ \\t]{1,4}(?:to|and|or|und|zu|auf)[ \\t]{1,4}|[ \\t]{0,4}[/,|:][ \\t]{0,4})";
// A quote may never close: the text was cut there.
const VALUE = `(${QUOTED}|["'\`]?[^\\s"'\`][^\\s]{0,300})`;
const MARKS = "[\"'`*_)\\]]{0,4}";
const SPACE = "[ \\t]{0,4}";
const OF = "(?:[ \\t]{1,4}(?:for|of|on|to|in|at)[ \\t]{1,4}[^\\n.:;=|\"'`]{1,60}?)?";
const named = (name, rest, flags = "giu") => new RegExp(`(?<![\\p{L}\\d_-])([\\w-]{0,60}?${name}${WHICH}${rest}`, flags);

// "password: …", "API_KEY=…", '"clientSecret": "…"', "**Password:** …"
const PASSWORD_IS = named(PASSWORD, `${MARKS}${SPACE}(?::=|=>|->|→|[:=])${SPACE}\\*{0,2}${SPACE})${VALUE}`);
const KEY_IS = named(KEY, `${MARKS}${SPACE}(?::=|=>|->|→|[:=])${SPACE}\\*{0,2}${SPACE})${VALUE}`);
// Its value stands alone on the next line, or in a block there.
const NEXT_LINE = named(`(?:${PASSWORD}|${KEY})`, `${MARKS}${SPACE}(?::|is:?)?\\*{0,2}${SPACE}(?:\\r?\\n[ \\t]{0,8}){1,2}(?:\\s{0,8}\`\`\`[^\\n]{0,20}\\n)?[ \\t]{0,8}(?:[-*] )?)(${QUOTED}|[^\\s"'\`][^\\s]{3,300})(?=[ \\t]*(?:\\r?\\n|$))`);
// "the password is …", "changed the password to …", "with password …", "| password | … |"
const IN_WORDS = named(`(?:${PASSWORD}|${KEY})`, `${MARKS}(?:${OF}(?:['’]s|[ \\t]{1,4}(?:is|was|are|to|as|from|now|of|ist|lautet)):?[ \\t]{1,4}(?:now |changed |set |simply |just ){0,3}(?:(?:to|from|as) )?|${OF}${SPACE}[:=]${SPACE}|${SPACE}\\|${SPACE})\\*{0,2})${VALUE}`);
// Several words: "password = correct horse battery staple".
const PHRASE_IS = named(PASSWORD, `${MARKS}${SPACE}[:=]\\*{0,2}${SPACE})([a-z]{2,12}(?:[ -][a-z]{2,12}){3,9})(?=[ \\t]*(?:\\r?\\n|$))`);
const BESIDE = named(PASSWORD, `(?:[ \\t]{1,4}[(]?|>))(${QUOTED}|["'\`]?[^\\s"'\`<][^\\s<]{0,300})`);
// "pw: …", "pass: …", "PIN is 4829"
const SHORT = /(?<![\p{L}\d_-])((?:pw|pass)["'`*]{0,3}[ \t]{0,4}[:=][ \t]{0,4}["'`*]{0,3})([^\s"'`]{4,300})/giu;
const PIN = /(?<![\p{L}\d_-])(pin(?:[ -]?code)?["'`*]{0,3}(?:[ \t]{0,4}[:=]|[ \t]{1,4}(?:is|was|to))[ \t]{0,4}["'`*]{0,3})(\d{4,8})(?!\d|\.\d)/giu;
// One more behind it: "changed from … to …", "dana / …", "… and …"
const ONE_MORE = new RegExp(`(\\[redacted\\]["'\`*)]{0,3}${JOINED})${VALUE}`, "giu");
// Somewhere behind such a name, in a list or a table: only what no word, file or version looks like.
const LOGINS = "(?:credentials?|log-?ins?|zugangsdaten|anmeldedaten|sshpass)";
const NEARBY = new RegExp(`(?<![\\p{L}\\d])((?:${PASSWORD}|${LOGINS})(?![\\p{L}\\d]))([\\s\\S]{1,240})`, "giu");
const LIST = new RegExp(`(?<![\\p{L}\\d])((?:${PASSWORD}|${KEY}|${LOGINS}|tokens?|keys?)s?[^\\n]{0,40}\\r?\\n(?:[ \\t]*\\r?\\n)?)((?:[ \\t]{0,8}(?:[-*•]|\\d{1,2}[.)])[ \\t][^\\n]{0,400}(?:\\r?\\n|$)){1,50})`, "giu");
const IN_LIST = /((?:[:=→|]|->|=>|[ \t][-–—])[ \t]{0,4})([^\s]{4,300})(?=[ \t]*(?:\r?\n|$))/g;
const PIECE = /[^\s"'`<>|,;()[\]{}]{6,80}/g;
const strong = (value) => {
  const text = value.replace(/^\W+|[.,;:!?*]+$/g, "");
  return /\p{L}/u.test(text) && /\d/.test(text) && /[\p{L}\d][!#$%^&*?~+@]/u.test(text) && !/[/\\=]|@\d|\d%|\(|^[\w.+-]+@[\w-]+\.|^[\w-]+#\d+$|^[\w.-]+[~^]\d+$|^v?\d+\.\d/.test(text);
};
// "--password …", "-u name:…"
const FLAG = /(?<![\w-])(--[\w-]{0,40}(?:password|passwd|pass|pwd|token|secret|api-?key)[ \t]{1,4})("[^"\r\n]{1,300}"|'[^'\r\n]{1,300}'|[^\s"'`-][^\s]{0,300})/gi;
const SIGNS_IN_WITH = /(?<![\w-])((?:(?:sshpass|redis-cli|(?:docker|podman|npm|registry|oc|az|cf) login|mongo\w{0,8})\b[^\n]{0,160}?[ \t]-(?:p|a)[ \t]{0,2}|(?:mysql|mariadb)\w{0,8}\b[^\n]{0,160}?[ \t]-p)["']?)([^\s"'`-][^\s"'`]{2,300})/g;
const LOGIN = /(?<![\w-])((?:-u|--user)[ \t]{1,4}["']?[^\s:"'`]{1,100}:)([^\s"'`]{3,300})/g;
// "used … as the password"
const BEFORE_NAME = new RegExp(`(?<![\\p{L}\\d_])((?:us(?:e|ed|ing)|enter(?:ed|ing)?|typ(?:e|ed|ing)|cho(?:se|ose|sen)|pick(?:ed)?|set|sent|gave|with|tr(?:y|ied)|put|took|take)[ \\t]{1,4})(${QUOTED}|[^\\s"'\`]{4,200})(?=[ \\t]{1,4}(?:as|for|in as)[ \\t]{1,4}(?:the |its |my |your |their |a |an |our ){0,1}(?:new |old |temporary |[\\w-]{2,20} ){0,2}(?:${PASSWORD}|${KEY}|(?:pass|pin|log-?in|sign-?in|verification|security|confirmation|one-time|2fa|mfa|sms)[ -]?code|pin)(?![\\p{L}\\d]))`, "giu");
// "Log in with dana / …", "curl -b 'sid=…'"
const LOG_IN_AS = /(?<![\p{L}\d])((?:log|sign)(?:ged|ging|ned|ning)?[ -]?in (?:with|as|using)[ \t]{1,4}[^\s/]{1,100}[ \t]{0,2}\/[ \t]{0,2})([^\s"'`]{4,300})/giu;
const SENDS_COOKIE = /(?<![\w-])(curl\b[^\n]{0,400}?[ \t](?:-b|--cookie)[ \t=]{0,2})("[^"\n]{1,4000}"|'[^'\n]{1,4000}'|[^\s"'`]{4,4000})/g;
// "Backup codes:" and one or more of them behind it, or a line each.
const A_CODE = "(?<![\\w-])(?:[A-Za-z0-9]{4,12}(?:-[A-Za-z0-9]{4,12}){1,4}|(?=[A-Za-z]{0,11}\\d)[A-Za-z0-9]{6,12}|\\d{4}[ ]\\d{4})";
// What is still part of it: "…&x", or a last short group of digits.
const ITS_REST = "(?:[^\\s\\w\"'`*,;|.:!?)\\]}-][^\\s\"'`|]{0,60}|(?:[ ]\\d{1,3}(?![\\w-])){1,3})?";
const CODES_IN_LINE = `(?:(?:[-*•]|\\d{1,2}[.)])[ \\t]{1,4})?["'\`*]{0,3}${A_CODE}${ITS_REST}["'\`*]{0,3}(?:[ \\t]{0,4}[,;|]?[ \\t]{0,8}["'\`*]{0,3}${A_CODE}${ITS_REST}["'\`*]{0,3}){0,19}(?![\\w-])`;
const CODES = new RegExp(`(?<![\\p{L}\\d])((?:back-?up|recovery|one-time|scratch|emergency|2fa|mfa|two-factor|log-?in|sign-?in|verification|security)[ -]codes?["'\`*_)]{0,4}(?:[^\\n:]{0,60}(?::|(?=\\r?\\n))|[ \\t]{1,4}(?:is|are|was|were)(?=[ \\t]))[*_]{0,2}[ \\t]{0,4}(?:\\r?\\n[ \\t]{0,8}){0,2}(?:\`\`\`[^\\n]{0,20}\\n[ \\t]{0,8})?)(${CODES_IN_LINE}(?:[ \\t,;.]{0,4}(?:\\r?\\n[ \\t]{0,8}){1,2}${CODES_IN_LINE}){0,49})`, "giu");
// Any other key or token: only when what follows looks like one.
const MAYBE = /(?<![\p{L}\d_-])([\w-]{0,60}?(?:token|key|pass|cookie|cred(?:ential)?s?|dsn|pin|signature)["'`*_)\]]{0,4}[ \t]{0,4}(?:(?::=|=>|[:=])[ \t]{0,4}\*{0,2}[ \t]{0,4}|(?:is|was|to)[ \t]{1,4}|[ \t]{1,4}\(?))("[^"\r\n]{1,300}"|'[^'\r\n]{1,300}'|`[^`\r\n]{1,300}`|[^\s"'`][^\s]{0,300})/giu;
const IN_ENVIRONMENT = /(?<![\w-])([A-Z0-9_]{0,60}(?:KEY|TOKEN|SECRET|PASS|PWD|PASSWORD|DSN|CREDENTIALS?|AUTH)=)("[^"\r\n]{1,300}"|'[^'\r\n]{1,300}'|[^\s"'`][^\s]{0,300})/g;
const ONE_TIME = /\b((?:[Oo]ne[- ][Tt]ime|[Vv]erification|[Ll]og-?in|[Ss]ign[- ]?in|[Ss]ecurity|[Cc]onfirmation|[Dd]evice|[Uu]ser|[Bb]ackup|[Rr]ecovery|[Ii]nvit(?:e|ation)|2(?:fa|FA)|[Tt]wo[- ][Ff]actor|mfa|MFA|sms|SMS|[Aa]uth(?:entication|orization)?)[- ](?:pass)?(?:[Cc]odes?|pin|PIN)[ \t]{0,4}(?:is|was|:|=)?[ \t]{0,4}["'`*]{0,3})(\d[\d -]{2,8}\d(?!\d|\.\d)|[A-Z0-9]{3,5}-[A-Z0-9]{3,5}\b|(?=[A-Z]{0,9}\d)[A-Z0-9]{6,10}\b)/g;
const SIX_DIGITS = /(?<!(?:exit|status|error|return|zip|postal|area|country|response|result|colou?r)[ _-]?)\b(code["'`*]{0,3}(?: is|:)?[ \t]{1,4}["'`*]{0,3})(\d{3}[ -]?\d{3})(?!\d|\.\d)/gi;
const CODE_ALONE = /(?<![\w-])((?:code|_auth(?:token)?|access_token|id_token|refresh_token)=)(?=[^\s&]{0,300}\d)([^\s&"'`]{8,2000})/gi;
const PHRASE = /\b((?:(?:seed|recovery|backup)[ _-]?(?:phrase|words)|mnemonic)[^\n]{0,20}\n?[^\S\n]{0,8}["'`]{0,3})((?:[a-z]{3,8}[ ,]{1,3}){11,23}[a-z]{3,8})/gi;

// --- Secrets by their own look ------------------------------------------------------

const NEXT = "(?:(?:\\s|\\\\[rn]|[>|#*+](?=\\s))+";
const KEY_BLOCK = new RegExp(`-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----(?:[\\s\\S]{0,20000}?-----END [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----|${NEXT}(?:[\\w-]{1,30}: [^\\n]{0,200}|[A-Za-z0-9+/=]{16,}))*(?:${NEXT}[A-Za-z0-9+/=]+$))?)`, "g");
const PUTTY = /(Private-Lines: \d{1,3})(?:\s+[A-Za-z0-9+/=]{16,}|\s+[A-Za-z0-9+/=]{1,64}(?=\s*(?:\nPrivate-MAC|$)))+/g;
const START = "(?<![A-Za-z0-9])";
const TOKENS = new RegExp(`${START}(?:${[
  "gh[pousr]_[A-Za-z0-9]{10,}", "github_pat_\\w{10,}", "gl(?:pat|dt|rt|ptt|cbt|ft|soat)-[\\w-]{10,}",
  "xox[a-z](?:\\.xox[a-z])?-[\\w-]{8,}", "xapp-[\\w-]{8,}", "(?:AKIA|ASIA|ABIA|ACCA)[A-Z0-9]{12,}",
  "AIza[\\w-]{20,}", "ya29\\.[\\w.-]{10,}", "GOCSPX-[\\w-]{10,}", "1//0[\\w-]{20,}",
  "eyJ[\\w-]{8,}(?:\\.[\\w-]{2,}){0,4}", "SG\\.[\\w-]{16,}\\.[\\w-]{16,}", "[MNO][\\w-]{22,28}\\.[\\w-]{6}\\.[\\w-]{27,}", "\\d{8,12}:AA[\\w-]{30,}",
  "AGE-SECRET-KEY-[A-Z0-9]{20,}",
].join("|")})`, "g");
// These beginnings are also ordinary ones ("sk-learn"), so what follows must not read as words.
const PREFIXED = new RegExp(`${START}(?:(?:sk|rk|pk|sess|whsec)[-_]|(?:npm|hf|shp(?:at|ca|pa|ss)|do[opr]_v1|sbp|lin_(?:api|oauth)|ntn|figd|gsk|r8|glsa|phx|pscale_\\w{2,6}|rnd|cfut|cfat)_|(?:pypi|xai|nvapi|pplx|tvly|sntr[a-z]{1,3})[-_])[A-Za-z0-9_-]{8,}`, "g");
const readsAsWords = (text) => !/[A-Za-z]{14}/.test(text) && text.length < 40 && !/\d/.test(text.replace(/^(?:do[opr]_v1|r8)_/, "")) && !(/[a-z]/.test(text) && /[A-Z]/.test(text));
const LONE = /(?<![\w/.+=-])(?:0x)?[A-Za-z0-9_+/-]{32,}={0,2}(?![\w/])/g;
const A_FINGERPRINT = /(?:sha-?\d{1,3}|md5|digest|checksum|integrity|hash|commit|revision|etag|transaction|tx|block|base64)["'`*]{0,3}[\s:=@,(]{0,4}["'`*]{0,3}$/i;
function alone(value, before) {
  if (/^sha\d{3}-/.test(value) || A_FINGERPRINT.test(before)) return false;
  const text = value.replace(/^0x/, "");
  if (/^[0-9a-f]+$/i.test(text)) return text.length >= 64; // A shorter one is a commit or an id.
  if (/^[0-9a-f-]+$/i.test(text) || /^diff-[0-9a-f]+/.test(text)) return false;
  if (/\//.test(text) && text.length < 40 || /[a-z]{6}/.test(text)) return false;
  const digits = (text.match(/\d/g) || []).length;
  if (!/[A-Z]/.test(text)) return /^\w+$/.test(text) && random(text);
  // Some clouds' keys are forty characters, now and then with a single digit.
  return /[a-z]/.test(text) && digits >= (text.length === 40 && (text.match(/[A-Z]{2,}/g) || []).length > 2 ? 1 : 2);
}

// --- Links ----------------------------------------------------------------------

const LOGIN_IN_LINK = /(?<![A-Za-z0-9+.-])([A-Za-z][A-Za-z0-9+.-]{0,20}:\/\/)[^\s/@:]{0,200}:(?!\d{1,5}(?:\/|$))[^\s"'`<>]{0,300}@(?=[\w[])/g;
const KEY_IN_LINK = /(?<![A-Za-z0-9+.-])([A-Za-z][A-Za-z0-9+.-]{0,20}:\/\/)([\w%~-]{16,200})(:[^\s/@]{0,200})?@(?=[\w[])/g;
const HOOK = /(hooks\.slack\.com\/(?:services|workflows|triggers)\/|discord(?:app)?\.com\/api\/(?:v\d+\/)?webhooks\/)[\w/-]{8,}/gi;
const LINK = /(?<![A-Za-z0-9+.-])[A-Za-z][A-Za-z0-9+.-]{0,20}:\/\/[^\s"'`<>]{4,4000}/g;
const CODE_IN_LINK = /([?&#;](?:[\w.-]{0,40}(?:token|secret|passw(?:or)?d|pwd|signature|credential|api[_-]?key|jwt|otp|ticket|code|assertion|verifier|challenge)|sig|SAML(?:Request|Response)|auth|authorization)=)(?!\[redacted\])([^&#\s"'`<>)\]]{4,})/gi;
const MAYBE_IN_LINK = /([?&#;][\w.-]{0,40}=)(?!\[redacted\])([^&#\s"'`<>)\]]{16,})/g;
const SIGNS_IN = /[/._-](?:log-?in|sign-?in|sign-?up|auth|oauth2?|sso|magic(?:-?link)?|verify|verification|confirm|activate|activation|reset|password|invit(?:e|ation)|callback|token|otp|recover|recovery)(?=[/._?#-]|$)/i;
function cleanLink(link) {
  const at = link.search(/[?#]/), path = at < 0 ? link : link.slice(0, at), rest = at < 0 ? "" : link.slice(at);
  const signsIn = SIGNS_IN.test(path);
  const cleanPath = !signsIn ? path : path.split("/").map((part, index, parts) => {
    const text = bare(part);
    return index > 2 && !/^(?:commit|commits|tree|blob|compare)$/.test(parts[index - 1]) && !text.includes(".") && (random(text) || /^[0-9a-f]{16,}$/i.test(text) || /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(text))
      ? part.replace(text, () => GONE) : part;
  }).join("/");
  return cleanPath + rest.replace(CODE_IN_LINK, `$1${GONE}`).replace(MAYBE_IN_LINK, (all, name, value) => (signsIn && random(value) ? name + GONE : all));
}

// --- Signing in to a service -------------------------------------------------------

const AUTHORIZATION = /\b((?:proxy-)?authorization["'`*]{0,3}[ \t]{0,4}[:=][ \t]{0,4}["'`]{0,2})((?:basic|bearer|digest|token|negotiate|apikey)[ \t]{1,4})?([^\s"'`,}<>]{4,2000})/gi;
const BEARER = /\b(bearer[ \t]{1,4}["'`]?)([\w.~+/=-]{8,2000})/gi;
const BASIC = /\b(basic[ \t]{1,4})(?=[A-Za-z0-9+/]{0,200}[\d=])([A-Za-z0-9+/]{8,2000}={0,2})/gi;
const COOKIE = /\b((?:set-)?cookie["'`*]{0,3}[ \t]{0,4}:[ \t]{0,4}["'`]{0,2})[^\s=;"'`]{1,100}=[^\r\n"'`]{4,4000}/gi;

// --- The home folder -----------------------------------------------------------------

const BEFORE_PATH = "(?<![\\w.~-])";
const escaped = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const NOT_A_PERSON = /^(?:shared|public|default|default user|all users|guest)$/i;
let homes = {};
function ownHome() {
  const home = os.homedir();
  if (homes.home !== home) {
    const parts = String(home || "").split(/[\\/]+/).filter(Boolean);
    // As it is spelled here, or with the other slash, or with a doubled one as in JSON.
    homes = { home, find: parts.length > 1 ? new RegExp(`${BEFORE_PATH}${/^[\\/]/.test(home) ? "[\\\\/]" : ""}${parts.map(escaped).join("[\\\\/]{1,2}")}(?![\\w.-])`, "g") : null };
  }
  return homes.find;
}
const ANY_HOME = new RegExp(`${BEFORE_PATH}(?:/Users/|[A-Za-z]:(?:\\\\{1,2}|/)Users(?:\\\\{1,2}|/))([^\\s/\\\\"'\`:*?<>|,;(){}\\[\\]]+)`, "g");
const SERVER_HOME = new RegExp(`${BEFORE_PATH}/home/([^\\s/\\\\"'\`:*?<>|,;(){}\\[\\]]+)(?=/)`, "g");
function shortenHome(text) {
  const find = ownHome();
  return (find ? text.replace(find, "~") : text)
    .replace(ANY_HOME, (all, name) => { const end = /\.+$/.exec(name)?.[0] || ""; return NOT_A_PERSON.test(name) || end === name ? all : `~${end}`; })
    .replace(SERVER_HOME, "~");
}

// --- All of it ------------------------------------------------------------------------

// A table's column under such a name.
const TABLE = /(?<=^|\n)([ \t]*\|[^\n]*\|)[ \t]*\r?\n[ \t]*\|[ \t:|-]+\|[ \t]*(?:\r?\n[ \t]*\|[^\n]*)+/g;
const OF_SECRETS = new RegExp(`^[\\s*_\`]*(?:[\\w-]+ )?(?:${PASSWORD}|${KEY}|token|pin)[\\s*_\`]*$`, "iu");
function cleanTable(table, head) {
  const hidden = new Map(head.split("|").flatMap((cell, index) => (OF_SECRETS.test(cell) ? [[index, { strict: !A_PASSWORD.test(cell) }]] : [])));
  if (!hidden.size) return table;
  return table.split("\n").map((row, line) => (line < 2 ? row : row.split("|").map((cell, index) => (
    hidden.has(index) && !/\S\s+\S/.test(cell) && secret(cell.trim(), hidden.get(index)) ? cell.replace(/\S+/, hide) : cell)).join("|"))).join("\n");
}

/** An agent's words as they may leave this computer. Line breaks and length stay. */
function cleanWords(value) {
  if (typeof value !== "string" || !value) return "";
  const known = (all, name, text) => (taken(name, text) ? name + hide(text) : all);
  const likely = (all, name, text) => (taken(name, text, { strict: true }) || /^["'`]/.test(text) && taken(name, text) && !plain(bare(text)) && !bare(text).split(/\s+/).some(isWord) ? name + hide(text) : all);
  return shortenHome(value
    .replace(KEY_BLOCK, GONE)
    .replace(PUTTY, `$1 ${GONE}`)
    .replace(LOGIN_IN_LINK, `$1${GONE}@`)
    .replace(KEY_IN_LINK, (all, scheme, text) => (random(text) || /^[0-9a-f]{16,}$/i.test(text) ? `${scheme}${GONE}@` : all))
    .replace(HOOK, `$1${GONE}`)
    .replace(LINK, cleanLink)
    .replace(TOKENS, GONE)
    .replace(PREFIXED, (text) => (readsAsWords(text) ? text : GONE))
    .replace(COOKIE, `$1${GONE}`)
    .replace(AUTHORIZATION, (all, name, scheme = "", text) => (taken(name, text, { strict: !scheme && plain(text) }) ? name + scheme + GONE : all))
    .replace(BEARER, (all, name, text) => (/\d/.test(text) || text.length >= 24 ? name + GONE : all))
    .replace(BASIC, `$1${GONE}`)
    .replace(PHRASE, `$1${GONE}`)
    .replace(TABLE, cleanTable)
    .replace(PHRASE_IS, (all, name, text) => (text.split(/[ -]/).filter(isWord).length < 2 ? name + GONE : all))
    .replace(PASSWORD_IS, known)
    .replace(KEY_IS, (all, name, text, at, whole) => {
      // "Secret: stored in the keychain" is a sentence.
      const goesOn = plain(text) && /:[\s*]*$/.test(name) && /^[ \t]+\p{Ll}/u.test(whole.slice(at + all.length, at + all.length + 8));
      return goesOn ? all : known(all, name, text);
    })
    .replace(NEXT_LINE, (all, name, text) => (/:$/.test(text) || !/:[ \t*]*\r?\n/.test(name) && !taken(name, text, { strict: true }) ? all : known(all, name, text)))
    .replace(IN_WORDS, (all, name, text) => {
      const says = /^["'`]/.test(text) && !/\|\s*\**$/.test(name) && A_PASSWORD.test(name);
      return (says ? taken(name, text) : taken(name, text, { strict: true })) ? name + hide(text) : all;
    })
    .replace(BESIDE, likely)
    .replace(FLAG, known)
    .replace(SHORT, known)
    .replace(PIN, `$1${GONE}`)
    .replace(SIGNS_IN_WITH, known)
    .replace(LOGIN, (all, name, text) => (/^\d+$/.test(text) || STANDS_FOR_ONE.test(text) ? all : name + GONE))
    .replace(IN_ENVIRONMENT, known)
    .replace(MAYBE, (all, name, text) => {
      const value = bare(text), token = /token\W*(?:[:=]|is|was)\W*$/i.test(name) && value.length >= 8 && /[A-Za-z]/.test(value) && /\d/.test(value);
      return random(value) && !/\.[a-z]{2,5}$/.test(value) || token && taken(name, text) && !A_FILE.test(value) && !/^[a-z]+(?:-[a-z]+)?-\d{1,3}$/.test(value) ? name + hide(text) : all;
    })
    .replace(CODES, (all, name, codes) => (/\d/.test(codes) ? name + codes.replace(new RegExp(A_CODE + ITS_REST, "g"), GONE) : all))
    .replace(BEFORE_NAME, (all, before, text) => (taken("", text, { strict: !/^["']/.test(text) || /^\w+$/.test(bare(text)) }) ? before + hide(text) : all))
    .replace(LOG_IN_AS, (all, before, text) => (!A_FILE.test(bare(text)) && taken("", text, { strict: true }) ? before + hide(text) : all))
    .replace(SENDS_COOKIE, (all, before, text) => (text.includes("=") ? before + hide(text) : all))
    .replace(ONE_TIME, `$1${GONE}`)
    .replace(SIX_DIGITS, `$1${GONE}`)
    .replace(CODE_ALONE, known)
    .replace(ONE_MORE, (all, name, text) => (/\p{L}/u.test(text) && !A_FILE.test(bare(text)) && taken(name, text, { strict: true }) ? name + hide(text) : all))
    .replace(LIST, (all, name, lines) => name + lines.replace(IN_LIST, (item, before, text) => (/\p{L}/u.test(text) && !A_FILE.test(bare(text)) && taken("", text, { strict: true }) ? before + hide(text) : item)))
    .replace(NEARBY, (all, name, rest) => name + rest.replace(PIECE, (text) => (strong(text) ? hide(text) : text)))
    .replace(LONE, (text, at, whole) => (alone(text, whole.slice(Math.max(0, at - 24), at)) ? GONE : text)));
}

/**
 * An error in one short line. It is quoted without the text around it, so more
 * goes: whatever stands behind such a name, any long value, e-mail addresses.
 */
function cleanError(text) {
  if (typeof text !== "string") return "";
  return cleanWords(text)
    .replace(/\b(?:sk|rk|pk|sess)-[A-Za-z0-9_-]{8,}/g, GONE)
    // An Authorization value whatever its scheme; elsewhere "Basic" needs a credential-shaped value ("Basic plan" stays).
    .replace(/\b((?:proxy-)?authorization["']?\s*[:=]\s*["']?)((?:basic|bearer|digest|token)\s+)?[^\s"',}]+/gi, "$1$2[redacted]")
    .replace(/\bBearer\s+\S+/gi, "Bearer [redacted]")
    .replace(/\b([A-Za-z0-9_-]{0,100}(?:token|key|password|passwd|secret))(["']?\s*[:=]\s*["']?)[^\s"',}]+/gi, "$1$2[redacted]")
    .replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)*\.[A-Za-z]{2,}\b/g, "[email]")
    .replace(/[A-Za-z0-9+/_=-]{32,}/g, GONE)
    .replace(/\s+/g, " ").trim().slice(0, 300);
}

module.exports = { cleanWords, cleanError };
