// Heuristics that decide what a node *does*: talk to the outside world, call an LLM,
// cause side effects, or pause for a human.
import { nodeShortType, isSticky, isTrigger } from './workflow.js';

/** Nodes that only transform data inside n8n. Everything else is assumed to call out. */
const INTERNAL = new Set([
  'code', 'function', 'functionItem', 'set', 'if', 'switch', 'merge', 'noOp', 'wait', 'stickyNote', 'filter',
  'sort', 'limit', 'splitInBatches', 'itemLists', 'aggregate', 'splitOut', 'removeDuplicates', 'summarize',
  'respondToWebhook', 'dateTime', 'crypto', 'html', 'markdown', 'xml', 'renameKeys', 'compareDatasets',
  'executionData', 'stopAndError', 'start', 'executeWorkflow', 'form', 'moveBinaryData', 'convertToFile',
  'extractFromFile', 'editImage', 'compression', 'jwt', 'totp', 'debugHelper', 'noop',
]);

const LLM_TYPES = /^(agent|chainLlm|chainSummarization|chainRetrievalQa|openAi|anthropic|googleGemini|mistralAi|ollama|lmChat.*|lmOpenAi|lmCohere|informationExtractor|textClassifier|sentimentAnalysis)$/;
const LLM_HOSTS = /(api\.anthropic\.com|api\.openai\.com|generativelanguage\.googleapis\.com|api\.mistral\.ai|api\.groq\.com|openrouter\.ai|api\.cohere\.(ai|com)|api\.deepseek\.com|aiplatform\.googleapis\.com|bedrock-runtime\.)/i;

export const isLangchainSubNode = (node) =>
  /^@n8n\/n8n-nodes-langchain\.(lmChat|lm|embeddings|memory|tool|vectorStore|outputParser|textSplitter|document|retriever)/.test(node.type || '');

export function isExternalCall(node) {
  if (isSticky(node) || isTrigger(node)) return false;
  const t = nodeShortType(node);
  if (INTERNAL.has(t)) return false;
  if (isLangchainSubNode(node)) return false; // sub-nodes are called by their root node
  return true;
}

export function isLlmCall(node) {
  const t = nodeShortType(node);
  if (LLM_TYPES.test(t)) return true;
  if (t === 'httpRequest' && LLM_HOSTS.test(String(node.parameters?.url || ''))) return true;
  return false;
}

export const llmHost = (url) => LLM_HOSTS.test(String(url || ''));

const OUTBOUND_MESSAGE = new Set([
  'emailSend', 'gmail', 'microsoftOutlook', 'sendGrid', 'mailgun', 'mailjet', 'postmark', 'awsSes', 'mandrill',
  'slack', 'telegram', 'whatsApp', 'twilio', 'discord', 'mattermost', 'microsoftTeams', 'matrix', 'signal',
  'linkedIn', 'twitter', 'facebookGraphApi', 'vonage', 'messageBird', 'pushover', 'sms77', 'brevo', 'sendInBlue',
  'mailchimp', 'mailerLite', 'activeCampaign', 'convertKit', 'zulip', 'rocketchat', 'line',
]);
const PAYMENT = new Set(['stripe', 'payPal', 'quickbooks', 'xero', 'wise', 'chargebee', 'paddle', 'invoiceNinja', 'mollie']);
const SYSTEM_OF_RECORD = new Set([
  'hubspot', 'salesforce', 'pipedrive', 'zohoCrm', 'freshworksCrm', 'copper', 'agileCrm', 'keap', 'mondayCom',
  'postgres', 'mySql', 'microsoftSql', 'mongoDb', 'redis', 'supabase', 'airtable', 'baserow', 'nocoDb', 'notion',
  'googleSheets', 'microsoftExcel', 'googleDrive', 'dropbox', 'oneDrive', 'awsS3', 's3', 'nextCloud', 'box',
  'jira', 'github', 'gitlab', 'asana', 'trello', 'clickUp', 'shopify', 'wooCommerce', 'magento2', 'zendesk',
  'freshdesk', 'intercom', 'odoo', 'erpNext', 'googleCalendar', 'calendly', 'snowflake', 'elasticsearch',
  'wordpress', 'ghost', 'webflow', 'contentful', 'strapi', 'lexoffice', 'sevDesk', 'datev',
]);
const SHELL = new Set(['executeCommand', 'ssh', 'ftp']);
const READ_OPS = /^(get|getAll|getMany|list|search|read|lookup|find|download|query|count|exists|fetch|info|describe|retrieve)$/i;
const DESTRUCTIVE_OPS = /(delete|remove|purge|truncate|drop|clear|destroy|cancel|refund|void|archive)/i;
const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * Returns null for harmless nodes, or { category, severity, reason } for nodes with side effects
 * that a human should usually see before they run.
 */
export function riskOf(node) {
  if (!node || isSticky(node) || isTrigger(node) || node.disabled) return null;
  const raw = nodeShortType(node);
  const t = raw.replace(/Tool$/, ''); // gmailTool -> gmail, for AI agent tools
  const p = node.parameters || {};
  const op = String(p.operation || '');
  const resource = String(p.resource || '');

  if (op === 'sendAndWait') return null; // this *is* the approval step
  if (SHELL.has(t)) return { category: 'shell', severity: 'error', reason: 'runs shell commands or touches a remote server' };

  if (t === 'httpRequest' || raw === 'toolHttpRequest') {
    const method = String(p.method || p.requestMethod || 'GET').toUpperCase();
    if (llmHost(p.url)) return null;
    if (method === 'DELETE') return { category: 'destructive', severity: 'error', reason: 'sends an HTTP DELETE' };
    if (WRITE_METHODS.has(method)) return { category: 'write', severity: 'warning', reason: `sends an HTTP ${method} to an external API` };
    return null;
  }

  if (op && READ_OPS.test(op)) return null;
  if (op && DESTRUCTIVE_OPS.test(op)) return { category: 'destructive', severity: 'error', reason: `runs "${resource ? resource + '.' : ''}${op}"` };
  if (PAYMENT.has(t)) return { category: 'payment', severity: 'error', reason: 'touches payments or accounting' };
  if (OUTBOUND_MESSAGE.has(t)) return { category: 'message', severity: 'warning', reason: 'sends a message to people outside n8n' };
  if (SYSTEM_OF_RECORD.has(t)) {
    if (!op && /^(postgres|mySql|microsoftSql|snowflake)$/.test(t) && /\b(delete|drop|truncate)\b/i.test(String(p.query || ''))) {
      return { category: 'destructive', severity: 'error', reason: 'runs a destructive SQL statement' };
    }
    return { category: 'write', severity: 'warning', reason: `writes to ${raw}` };
  }
  if (raw === 'toolCode') return { category: 'code', severity: 'warning', reason: 'lets the AI run arbitrary code' };
  return null;
}

/** Nodes that stop the run until a person acts. */
export function isApproval(node) {
  if (!node || node.disabled) return false;
  const t = nodeShortType(node);
  const p = node.parameters || {};
  if (t === 'wait') return ['webhook', 'form'].includes(p.resume);
  if (t === 'form') return true;
  if (p.operation === 'sendAndWait') return true;
  return false;
}

/** Tool sub-nodes attached to an AI agent. */
export const isAiTool = (node) => /Tool$/.test(nodeShortType(node)) || /\.tool[A-Z]/.test(node.type || '') || /\.mcpClientTool$/.test(node.type || '');
