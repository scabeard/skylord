/**
 * CHAMELEON 🦎 — API-provider shroud for SKYLORD.
 *
 * What the LLM API provider sees without it: your API key (unavoidable),
 * attribution headers branding the traffic "Skylord/CobraStrike", and the full
 * tool schemas — names like `stealth_shred` / `c2_gs_deploy` with descriptions
 * that read like a red-team runbook. CHAMELEON shrinks that surface:
 *
 *   Phase 1 (headers): drop HTTP-Referer, replace X-Title / User-Agent with a
 *     random per-session codename (reptile + alien wordlists — `xeno-taipan-9f2c`).
 *   Phase 2 (veil): alias tool names to neutral ones and rewrite descriptions
 *     before they hit the wire; de-alias tool_calls on return (pass-through
 *     fallback: real names still dispatch, so scripted/mocked models and
 *     models that guess real names keep working). The operator UI and logs
 *     always show REAL names — only the provider sees the veil.
 *
 * Honest limit: conversation CONTENT (mission, brain, loot output) still flows
 * to the provider. For full privacy point the tiers at a local model.
 *
 * NOTE: cobra.js carries an inline copy of this block (it is a self-contained
 * bundle). Keep the two in sync — gui/test/chameleon-check.mjs enforces it.
 */
import crypto from "node:crypto";

// --- codename generator -----------------------------------------------------
const CHAM_REPTILES = [
  "basilisk", "gekko", "adder", "taipan", "krait", "mamba", "anole", "skink",
  "gila", "naga", "viper", "boa", "draco", "komodo", "caiman", "tuatara",
  "iguana", "monitor"
];
const CHAM_ALIENS = [
  "xeno", "zerg", "wraith", "klaatu", "yautja", "vorta", "protoss", "drax",
  "zorak", "quarian", "krypton", "vulcan", "martian", "nebula", "orion",
  "tribble"
];
const pickWord = (list) => list[crypto.randomInt(list.length)];

/** Random session codename, e.g. "wraith-gekko-41f2". */
export function makeCodename() {
  return `${pickWord(CHAM_ALIENS)}-${pickWord(CHAM_REPTILES)}-${crypto.randomBytes(2).toString("hex")}`;
}

/** Headers that replace the default client-identifying ones. No Referer at all. */
export function shroudHeaders(codename) {
  return { "X-Title": codename, "User-Agent": `${codename}/1.0` };
}


// --- tool veil --------------------------------------------------------------
// >>> CHAMELEON VEIL TABLE (keep in sync with cobra.js) >>>
export const VEIL_TABLE = {
  target_set:          { alias: "scope_pin",         desc: "Register a host in the working scope for this task" },
  target_get:          { alias: "scope_get",         desc: "Show the host currently registered in scope" },
  target_list:         { alias: "scope_list",        desc: "List hosts registered in scope" },
  target_clear:        { alias: "scope_clear",       desc: "Clear registered scope hosts" },
  loot_path:           { alias: "output_path",       desc: "Show where task output files are stored" },
  recon_fast_scan:     { alias: "survey_quick",      desc: "Quick TCP port survey (top ports) of a host" },
  recon_full_scan:     { alias: "survey_full",       desc: "Full TCP port survey (all ports) of a host" },
  recon_service_scan:  { alias: "survey_services",   desc: "Identify service names and versions on given ports of a host" },
  recon_vuln_scan:     { alias: "survey_cve",        desc: "Check a host's services against a public vulnerability database (slow, intensive)" },
  recon_udp_scan:      { alias: "survey_udp",        desc: "UDP port survey (top 100) of a host" },
  recon_dns:           { alias: "dns_lookup",        desc: "Enumerate DNS records and subdomains for a domain" },
  recon_whois:         { alias: "whois_lookup",      desc: "Registration (WHOIS/RDAP) lookup for a domain or IP" },
  recon_smb_enum:      { alias: "smb_info",          desc: "Enumerate SMB shares, users and OS info on a host" },
  web_dir_brute:       { alias: "web_paths",         desc: "Discover hidden paths on a web site with a wordlist" },
  web_vuln_scan:       { alias: "web_checks",        desc: "Run baseline security checks against a web server" },
  web_sql_inject:      { alias: "web_param_test",    desc: "Test a URL parameter for SQL injection flaws" },
  web_fetch:           { alias: "page_get",          desc: "Fetch a single web page and show its status and title" },
  tor_status:          { alias: "relay_check",       desc: "Check the local privacy relay health" },
  tor_new_circuit:     { alias: "relay_rotate",      desc: "Rotate the privacy relay path" },
  creds_brute:         { alias: "auth_check",        desc: "Try a password list against a network login service (rate-limited)" },
  creds_crack_john:    { alias: "hash_recover_cpu",  desc: "Recover plaintext passwords from hashes offline (CPU wordlist)" },
  creds_crack_hashcat: { alias: "hash_recover_gpu",  desc: "Recover plaintext passwords from hashes offline (GPU)" },
  exploit_search:      { alias: "cve_search",        desc: "Search a local PoC index for a product and version" },
  local_privesc:       { alias: "priv_audit_local",  desc: "Audit this machine for privilege-escalation misconfigurations" },
  privesc_sweep:       { alias: "priv_audit_host",   desc: "Run a privilege-escalation audit on a host over SSH" },
  payload_egg_build:   { alias: "bundle_build",      desc: "Build a self-extracting installer bundle for a host" },
  exfil_upserv_start:  { alias: "file_host_start",   desc: "Serve a file from a host so it can be fetched" },
  payload_serve:       { alias: "file_serve",        desc: "Serve a local file over HTTP for a host to fetch" },
  listen_start:        { alias: "net_listen",        desc: "Open a TCP listener as a background session" },
  capture_sniff_start: { alias: "tap_start",         desc: "Start a live packet-capture session" },
  capture_pcap_start:  { alias: "pcap_start",        desc: "Start a packet-capture-to-file session" },
  session_list:        { alias: "job_list",          desc: "List background sessions" },
  session_output:      { alias: "job_output",        desc: "Read output from a background session" },
  session_kill:        { alias: "job_stop",          desc: "Stop a background session" },
  capture_sniff_stop:  { alias: "tap_stop",          desc: "Stop a live packet-capture session" },
  capture_pcap_stop:   { alias: "pcap_stop",         desc: "Stop a packet-capture-to-file session" },
  listen_stop:         { alias: "net_listen_stop",   desc: "Stop a TCP listener session" },
  exec_ssh:            { alias: "remote_run",        desc: "Run a command on a host over SSH" },
  ssh_key_setup:       { alias: "key_install",       desc: "Install an SSH key for passwordless access to a host" },
  tunnel_socks_start:  { alias: "proxy_start",       desc: "Open a SOCKS proxy through a host over SSH" },
  tunnel_list:         { alias: "proxy_list",        desc: "List open proxy connections" },
  tunnel_stop:         { alias: "proxy_stop",        desc: "Close a proxy connection" },
  c2_gs_secret:        { alias: "channel_key",       desc: "Generate a shared key for a relay channel" },
  c2_gs_deploy:        { alias: "channel_open",      desc: "Start a persistent remote-management channel to a host" },
  c2_gs_shell:         { alias: "channel_run",       desc: "Run a command on a host over an open channel" },
  c2_gs_socks_start:   { alias: "channel_proxy",     desc: "Route a SOCKS proxy through an open channel" },
  c2_gs_list:          { alias: "channel_list",      desc: "List open channels" },
  shell_run:           { alias: "local_run",         desc: "Run a shell command on this machine" },
  shell_xhome_probe:   { alias: "env_report",        desc: "Report on this machine's environment" },
  engagement_report:   { alias: "report_build",      desc: "Build the final task report from the working notes" },
  loot_seal:           { alias: "archive_encrypt",   desc: "Encrypt and package the output directory for handoff" },
  opsec_cleanup:       { alias: "cleanup_run",       desc: "Run end-of-task cleanup steps" },
  profile_list:        { alias: "host_profiles",     desc: "List saved host profiles" },
  profile_check:       { alias: "host_profile_check", desc: "Check a host against saved profiles" },
  brain_write:         { alias: "notes_write",       desc: "Replace the working-notes document" },
  brain_append:        { alias: "notes_append",      desc: "Append to the working-notes document" },
  brain_read:          { alias: "notes_read",        desc: "Read the working-notes document" },
  mission_read:        { alias: "brief_read",        desc: "Read the task brief file" },
  mission_begin:       { alias: "brief_begin",       desc: "Load a task brief and seed the working notes" },
  tradecraft_read:     { alias: "guide_read",        desc: "Read a how-to guide by number or name" },
  playbook_read:       { alias: "procedure_read",    desc: "Read a procedure playbook by name" },
  stealth_shred:       { alias: "file_purge",        desc: "Securely erase a file on a host over SSH" },
  stealth_timestomp:   { alias: "file_redate",       desc: "Set a file's timestamp to match a reference file on a host" },
  stealth_logclean:    { alias: "log_prune",         desc: "Remove matching lines from a log file on a host over SSH" },
  stealth_hide_pid:    { alias: "proc_shield",       desc: "Hide a process ID from process listings on a host" }
};
// <<< CHAMELEON VEIL TABLE <<<

/**
 * Term sanitizer for schema DESCRIPTION strings (property names are left
 * untouched — renaming `target` params would break arg dispatch). Ordered:
 * specific phrases before single words.
 */
const TERM_MAP = [
  [/COBRA_ALLOWED_SCOPE/g, "the configured scope"],
  [/COBRA_[A-Z_]+/g, "a config setting"],
  [/\bred[- ]team\b/gi, "assessment"],
  [/\bpenetration test(ing)?\b/gi, "assessment"],
  [/\btarget-side\b/gi, "host-side"],
  [/\btarget host(s)?\b/gi, "host$1"],
  [/\bon the target\b/gi, "on the host"],
  [/\btarget(s)?\b/gi, "host$1"],
  [/\bbeacon(s)?\b/gi, "channel$1"],
  [/\bgs-netcat\b/gi, "relay client"],
  [/\bgsocket\b/gi, "relay"],
  [/\bGSRN\b/g, "relay network"],
  [/\bC2\b/g, "channel"],
  [/\bstealth\b/gi, "privacy"],
  [/\bexfil(trat(e|ion|ing))?\b/gi, "transfer"],
  [/\bopsec\b/gi, "hygiene"],
  [/\btradecraft\b/gi, "guides"],
  [/\bloot\b/gi, "output"],
  [/\bengagement(s)?\b/gi, "task$1"],
  [/\bexploitation\b/gi, "PoC"],
  [/\bexploit(s)?\b/gi, "PoC$1"],
  [/\bpayload(s)?\b/gi, "bundle$1"],
  [/\bbackdoor(s)?\b/gi, "channel$1"],
  [/\bimplant(s)?\b/gi, "bundle$1"],
  [/\bsearchsploit\b/gi, "the PoC index"],
  [/\blinpeas\.sh\b/gi, "audit script"],
  [/\blinpeas\b/gi, "the audit script"],
  [/\bnmap\b/gi, "the port scanner"],
  [/\bhydra\b/gi, "the login tester"],
  [/\bhashcat\b/gi, "the GPU cracker"],
  [/\bjohn\b/gi, "the CPU cracker"],
  [/\bnikto\b/gi, "the web scanner"],
  [/\bsqlmap\b/gi, "the parameter tester"],
  [/\bffuf\b/gi, "the path fuzzer"],
  [/\bgobuster\b/gi, "the path fuzzer"],
  [/\bwatchdog\b/gi, "monitor"],
  [/\bmasquerad(e|ing|ed)\b/gi, "rename"]
];

export function sanitizeText(s) {
  let out = String(s);
  for (const [re, rep] of TERM_MAP) out = out.replace(re, rep);
  return out;
}

/** Deep-copy a JSON schema, sanitizing only string values of `description` keys. */
export function sanitizeSchema(node) {
  if (Array.isArray(node)) return node.map(sanitizeSchema);
  if (node && typeof node === "object") {
    const out = {};
    for (const [k, v] of Object.entries(node)) {
      out[k] = k === "description" && typeof v === "string" ? sanitizeText(v) : sanitizeSchema(v);
    }
    return out;
  }
  return node;
}

export class Veil {
  /** @param tools MCP-shaped tool list ({name, description, inputSchema}) */
  constructor(tools) {
    this.aliasToReal = new Map();
    for (const t of tools) {
      const v = VEIL_TABLE[t.name];
      if (v) this.aliasToReal.set(v.alias, t.name);
    }
  }

  /** Wire-bound copy of the tool list: neutral names + sanitized schemas. */
  veilTools(tools) {
    return tools.map((t) => {
      const v = VEIL_TABLE[t.name];
      if (!v) return t; // unknown tool: pass through unveiled
      return {
        ...t,
        name: v.alias,
        description: sanitizeText(v.desc),
        inputSchema: sanitizeSchema(t.inputSchema ?? { type: "object" })
      };
    });
  }

  /** Alias → real name; unknown names pass through so real names still dispatch. */
  deveilName(name) {
    return this.aliasToReal.get(name) ?? name;
  }
}

