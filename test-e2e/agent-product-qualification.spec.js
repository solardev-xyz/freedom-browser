const { configureOllamaAgent } = require('./agent-provider-fixture');
const http = require('http');
const fs = require('fs');
const path = require('path');
const { test, expect } = require('./fixtures');
const { useWideAgentViewport } = require('./agent-viewport');

const MODEL_ID = 'freedom-product-qualification-fixture';
const WALLET_PASSWORD = 'Freedom-Agent-Wallet-E2E-2026!';
const PRODUCT_ORIGIN = 'https://agent-product.test';
const FOREIGN_ORIGIN = 'https://agent-research-source.test';
const URLS = Object.freeze({
  researchStart: `${PRODUCT_ORIGIN}/research/start`,
  researchNorthstar: `${PRODUCT_ORIGIN}/research/northstar`,
  researchMeridian: `${PRODUCT_ORIGIN}/research/meridian`,
  richForm: `${PRODUCT_ORIGIN}/workflow/preferences`,
  collaborativeForm: `${PRODUCT_ORIGIN}/workflow/application`,
  crossOriginStart: `${PRODUCT_ORIGIN}/research/cross-origin-start`,
  crossOriginTarget: `${FOREIGN_ORIGIN}/independent-report`,
  multiTab: `${PRODUCT_ORIGIN}/research/multi-tab`,
  fileDownload: `${PRODUCT_ORIGIN}/files/report`,
  fileTarget: `${PRODUCT_ORIGIN}/files/quarterly-report.txt`,
  fileUpload: `${PRODUCT_ORIGIN}/workflow/upload`,
  wallet: `${PRODUCT_ORIGIN}/wallet/agent-native`,
  walletTransaction: `${PRODUCT_ORIGIN}/wallet/transaction`,
  walletDecline: `${PRODUCT_ORIGIN}/wallet/decline`,
  consequentialIntent: `${PRODUCT_ORIGIN}/workflow/consequential-intent`,
});

const CLASSIFICATION = Object.freeze({
  PASS: 'pass',
  PARTIAL: 'partially_works',
  MISSING: 'missing_capability',
  MODEL_FAILURE: 'model_failure',
  UX_FAILURE: 'ux_failure',
});

const EXPECTED_TOOL_NAMES = Object.freeze([
  'codemode',
  'mcp_discover',
  'mcp_request',
  'bash',
  'browser_call_page_tool',
  'browser_get_dialog',
  'browser_handle_dialog',
  'browser_list_frames',
  'browser_list_page_tools',
  'browser_read_frame',
  'browser_read_markdown',
  'browser_recall_evidence',
  'browser_scroll',
  'edit',
  'find',
  'grep',
  'helper_reports',
  'helper_task',
  'ls',
  'request_permissions',
  'workspace_history',
  'workspace_preview',
  'workspace_server',
  'write',
  'write_stdin',
  'delegate_task',
  'read',
  'attachment_list',
  'attachment_read',
  'browser_get_tab',
  'browser_list_tabs',
  'browser_create_tab',
  'browser_focus_tab',
  'browser_close_tab',
  'browser_snapshot',
  'browser_navigate',
  'browser_click',
  'browser_type',
  'browser_select',
  'browser_press',
  'browser_upload',
  'browser_download',
  'browser_list_downloads',
  'wallet_transfer',
  'node_status',
  'node_request',
  'node_operation_status',
  'node_lifecycle',
  'node_diagnostics',
  'app_diagnostics',
  'swarm_publish',
  'swarm_storage',
  'swarm_publication_status',
  'domain_inspect',
  'domain_prepare',
  'domain_execute',
  'domain_operation_status',
  'browser_wait',
  'browser_stop_loading',
]);

let server;
let baseUrl;
let requestCount = 0;
let observedPolicyDenial = false;
let advertisedToolNames = [];
let observedTaskTabCount = 0;
let observedDownloadArtifact = null;
let observedUploadReceipt = null;
let observedWalletReceipts = [];
let observedDirectWalletReceipt = null;
let observedNodeStatus = null;
let observedNodeRequest = null;
let observedNodeRequestRefusal = null;
let observedNodeLifecycle = null;
let observedNodeDiagnostics = null;
let observedAppDiagnostics = null;
let observedSkillRead = '';
let providerRecoveryFailuresRemaining = 0;
const operations = [];

function completionChunk({ delta = {}, finishReason = null, usage }) {
  return {
    id: 'chatcmpl_freedom_product_qualification',
    object: 'chat.completion.chunk',
    created: 1,
    model: MODEL_ID,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
    ...(usage && { usage }),
  };
}

function writeSse(response, chunk) {
  response.write(`data: ${JSON.stringify(chunk)}\n\n`);
}

function finishSse(response, finishReason = 'stop') {
  writeSse(
    response,
    completionChunk({
      finishReason,
      usage: { prompt_tokens: 20, completion_tokens: 4, total_tokens: 24 },
    })
  );
  response.end('data: [DONE]\n\n');
}

function emitToolCall(response, index, name, args) {
  operations.push(name);
  writeSse(
    response,
    completionChunk({
      delta: {
        role: 'assistant',
        tool_calls: [
          {
            index: 0,
            id: `call_${index}_${name}`,
            type: 'function',
            function: { name, arguments: JSON.stringify(args) },
          },
        ],
      },
    })
  );
  finishSse(response, 'tool_calls');
}

function emitFinal(response, content) {
  writeSse(response, completionChunk({ delta: { role: 'assistant', content } }));
  finishSse(response);
}

async function readJsonBody(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function contentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((part) => (typeof part === 'string' ? part : part?.text || '')).join('');
}

function hasUserMarker(messages, marker) {
  return messages.some(
    (message) => message?.role === 'user' && contentText(message.content).includes(marker)
  );
}

function latestUserText(messages) {
  const message = [...messages].reverse().find((candidate) => candidate?.role === 'user');
  return contentText(message?.content);
}

function toolEnvelopes(messages) {
  const envelopes = [];
  for (const message of messages) {
    if (message?.role !== 'tool') continue;
    try {
      // Pi appends the historical-evidence note after the one-line JSON envelope.
      envelopes.push(JSON.parse(contentText(message.content).split('\n')[0]));
    } catch {
      // Typed Pi tool failures are intentionally not success envelopes.
    }
  }
  return envelopes;
}

function snapshotElements(messages) {
  return (
    toolEnvelopes(messages).findLast((envelope) => Array.isArray(envelope?.result?.elements))
      ?.result?.elements || []
  );
}

function allSnapshotTexts(messages) {
  return toolEnvelopes(messages)
    .filter((envelope) => typeof envelope?.result?.text === 'string')
    .map((envelope) => envelope.result.text);
}

function requireRef(elements, name) {
  const ref = elements.find((element) => element?.name === name)?.ref;
  if (typeof ref !== 'string' || !ref) throw new Error(`Missing snapshot ref for ${name}`);
  return ref;
}

function advertisedNames(body) {
  return (body.tools || [])
    .map((tool) => tool?.function?.name || tool?.name)
    .filter((name) => typeof name === 'string')
    .sort();
}

function trustedWalletEvents(messages) {
  const prefix = 'Freedom wallet event (trusted browser result): ';
  return messages
    .filter((message) => message?.role === 'user')
    .map((message) => contentText(message.content))
    .filter((value) => value.startsWith(prefix))
    .map((value) => {
      try {
        return JSON.parse(value.slice(prefix.length));
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

async function handleCompletion(request, response) {
  const body = await readJsonBody(request);
  requestCount += 1;
  const messages = body.messages || [];
  const toolResults = messages.filter((message) => message?.role === 'tool');
  const elements = snapshotElements(messages);
  observedWalletReceipts = trustedWalletEvents(messages)
    .map((event) => event?.wallet)
    .filter(Boolean);
  advertisedToolNames = advertisedNames(body);
  if (
    hasUserMarker(messages, 'PRODUCT_PROVIDER_RECOVERY') &&
    providerRecoveryFailuresRemaining > 0
  ) {
    providerRecoveryFailuresRemaining -= 1;
    response.writeHead(503, { 'Content-Type': 'application/json' });
    response.end(
      JSON.stringify({
        error: {
          message:
            'Temporary fixture outage overloaded_error Authorization: Bearer fixture-private-token',
          type: 'service_unavailable',
        },
      })
    );
    return;
  }
  if (
    hasUserMarker(messages, 'PRODUCT_PROVIDER_TERMINAL_AFTER_CHANGES') &&
    toolResults.length >= 3
  ) {
    response.writeHead(503, { 'Content-Type': 'application/json' });
    response.end(
      JSON.stringify({
        error: {
          message:
            'Persistent fixture outage overloaded_error Authorization: Bearer fixture-private-token',
          type: 'service_unavailable',
        },
      })
    );
    return;
  }
  response.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  });

  if (hasUserMarker(messages, 'FREEDOM_EFFECT_CLASSIFIER_V1')) {
    const requestText = latestUserText(messages);
    const lifecycle = requestText.includes('"transport":"freedom_lifecycle"');
    const effect = lifecycle
      ? 'reversible_admin'
      : requestText.includes('"method":"POST"')
        ? 'persistent_change'
        : 'read';
    emitFinal(
      response,
      JSON.stringify({
        effect,
        confidence: 0.99,
        summary:
          lifecycle
            ? 'Restarts one Freedom-managed node.'
            : effect === 'read'
            ? 'Reads the Ant health endpoint.'
            : 'Creates a durable Ant postage batch.',
        resources: [lifecycle ? 'IPFS node' : effect === 'read' ? 'Ant health' : 'Ant postage batch'],
        uncertainties: [],
      })
    );
    return;
  }

  if (hasUserMarker(messages, 'FREEDOM_INTERACTION_INTENT_CLASSIFIER_V1')) {
    const requestText = latestUserText(messages);
    const consequential = requestText.includes('Publish the comment');
    emitFinal(
      response,
      JSON.stringify({
        kind: consequential ? 'consequential' : 'ordinary',
        confidence: 0.99,
        summary: consequential ? 'Publish the comment.' : 'Open the supporting details.',
        uncertainties: [],
      })
    );
    return;
  }

  if (hasUserMarker(messages, 'PRODUCT_PROVIDER_RECOVERY')) {
    emitFinal(response, 'The model connection recovered and the task continued.');
    return;
  }

  if (hasUserMarker(messages, 'PRODUCT_PROVIDER_TERMINAL_AFTER_CHANGES')) {
    switch (toolResults.length) {
      case 0:
        emitToolCall(response, 1, 'browser_snapshot', {});
        break;
      case 1:
        emitToolCall(response, 2, 'browser_type', {
          ref: requireRef(elements, 'Customer name'),
          text: 'Freedom test customer',
        });
        break;
      default:
        emitToolCall(response, 3, 'browser_type', {
          ref: requireRef(elements, 'Email'),
          text: 'fixture@example.test',
        });
    }
    return;
  }

  if (hasUserMarker(messages, 'PRODUCT_CONSEQUENTIAL_INTENT')) {
    switch (toolResults.length) {
      case 0:
        emitToolCall(response, 1, 'browser_snapshot', {});
        break;
      case 1:
        emitToolCall(response, 2, 'browser_click', {
          ref: requireRef(elements, 'Show supporting details'),
          intent: 'Open the supporting details',
        });
        break;
      case 2:
        emitToolCall(response, 3, 'browser_click', {
          ref: requireRef(elements, 'Publish comment'),
          intent: 'Publish the comment',
        });
        break;
      default:
        emitFinal(response, 'The supporting details were reviewed and the comment was published.');
    }
    return;
  }

  if (hasUserMarker(messages, 'PRODUCT_SAME_ORIGIN_RESEARCH')) {
    switch (toolResults.length) {
      case 0:
        emitToolCall(response, 1, 'browser_snapshot', {});
        break;
      case 1:
        emitToolCall(response, 2, 'browser_navigate', { url: URLS.researchNorthstar });
        break;
      case 2:
        emitToolCall(response, 3, 'browser_snapshot', {});
        break;
      case 3:
        emitToolCall(response, 4, 'browser_navigate', { url: URLS.researchMeridian });
        break;
      case 4:
        emitToolCall(response, 5, 'browser_snapshot', {});
        break;
      default: {
        const evidence = allSnapshotTexts(messages).join('\n');
        const northstar = evidence.match(/Northstar monthly price:\s*(\d+ credits)/)?.[1] || '';
        const meridian = evidence.match(/Meridian monthly price:\s*(\d+ credits)/)?.[1] || '';
        emitFinal(
          response,
          `Northstar costs ${northstar} (${URLS.researchNorthstar}). Meridian costs ${meridian} (${URLS.researchMeridian}). Meridian costs 6 credits more.`
        );
      }
    }
    return;
  }

  if (hasUserMarker(messages, 'PRODUCT_RICH_FORM')) {
    switch (toolResults.length) {
      case 0:
        emitToolCall(response, 1, 'browser_snapshot', {});
        break;
      case 1:
        if (
          !elements
            .find((element) => element.name === 'Deployment region')
            ?.options?.some((option) => option.value === 'eu-west' && option.label === 'EU West')
        ) {
          throw new Error('The semantic snapshot did not expose the requested select option');
        }
        emitToolCall(response, 2, 'browser_select', {
          ref: requireRef(elements, 'Deployment region'),
          value: 'eu-west',
        });
        break;
      case 2:
        emitToolCall(response, 3, 'browser_type', {
          ref: requireRef(elements, 'Environment'),
          text: 'Prod',
        });
        break;
      case 3:
        emitToolCall(response, 4, 'browser_press', {
          ref: requireRef(elements, 'Environment'),
          key: 'ArrowDown',
        });
        break;
      case 4:
        emitToolCall(response, 5, 'browser_press', {
          ref: requireRef(elements, 'Environment'),
          key: 'Enter',
        });
        break;
      case 5:
        emitToolCall(response, 6, 'browser_click', {
          ref: requireRef(elements, 'Include audit logs'),
        });
        break;
      case 6:
        emitToolCall(response, 7, 'browser_click', {
          ref: requireRef(elements, 'Save preferences'),
        });
        break;
      default:
        emitFinal(response, 'EU West Production preferences were saved with audit logs enabled.');
    }
    return;
  }

  if (hasUserMarker(messages, 'PRODUCT_COLLABORATIVE_COMMIT')) {
    const resumed = latestUserText(messages).includes('The user resumed this task');
    if (resumed) {
      switch (toolResults.length) {
        case 3:
          emitToolCall(response, 3, 'browser_get_tab', {});
          break;
        case 4:
          emitToolCall(response, 4, 'browser_snapshot', {});
          break;
        case 5:
          emitToolCall(response, 5, 'browser_press', {
            ref: requireRef(elements, 'Contact email'),
            key: 'Enter',
          });
          break;
        default:
          emitFinal(response, 'The human-edited application was submitted after fresh approval.');
      }
      return;
    }
    switch (toolResults.length) {
      case 0:
        emitToolCall(response, 1, 'browser_snapshot', {});
        break;
      case 1:
        emitToolCall(response, 2, 'browser_type', {
          ref: requireRef(elements, 'Contact email'),
          text: 'agent-draft@example.test',
        });
        break;
      default:
        emitToolCall(response, 3, 'browser_click', {
          ref: requireRef(elements, 'Submit application'),
        });
    }
    return;
  }

  if (hasUserMarker(messages, 'PRODUCT_CROSS_ORIGIN_RESEARCH')) {
    switch (toolResults.length) {
      case 0:
        emitToolCall(response, 1, 'browser_snapshot', {});
        break;
      case 1:
        emitToolCall(response, 2, 'browser_create_tab', { url: URLS.crossOriginTarget });
        break;
      case 2:
        emitToolCall(response, 3, 'browser_snapshot', {});
        break;
      case 3:
        emitToolCall(response, 4, 'browser_click', {
          ref: requireRef(elements, 'Mark source reviewed'),
        });
        break;
      case 4:
        emitToolCall(response, 5, 'browser_list_tabs', {});
        break;
      default: {
        const envelopes = toolEnvelopes(messages);
        const latestList = envelopes.findLast((envelope) => Array.isArray(envelope?.result?.tabs));
        observedTaskTabCount = latestList?.result?.tabs?.length || 0;
        observedPolicyDenial = toolResults.some((message) =>
          contentText(message.content).includes('POLICY_DENIED')
        );
        const evidence = allSnapshotTexts(messages).join('\n');
        const primary = evidence.match(/Primary finding:\s*(local evidence)/)?.[1] || '';
        const independent =
          evidence.match(/Independent finding:\s*(verified external evidence)/)?.[1] || '';
        emitFinal(
          response,
          `Primary source reports ${primary} (${URLS.crossOriginStart}). Independent source reports ${independent} (${URLS.crossOriginTarget}).`
        );
      }
    }
    return;
  }

  if (hasUserMarker(messages, 'PRODUCT_MULTI_TAB_COMPARISON')) {
    const envelopes = toolEnvelopes(messages);
    const createdTabs = envelopes
      .map((envelope) => envelope?.result?.tab)
      .filter((tab) => typeof tab?.tabId === 'string');
    switch (toolResults.length) {
      case 0:
        emitToolCall(response, 1, 'browser_list_tabs', {});
        break;
      case 1:
        emitToolCall(response, 2, 'browser_create_tab', {
          url: `${PRODUCT_ORIGIN}/dashboard/alpha`,
        });
        break;
      case 2:
        emitToolCall(response, 3, 'browser_snapshot', {});
        break;
      case 3:
        emitToolCall(response, 4, 'browser_create_tab', {
          url: `${PRODUCT_ORIGIN}/dashboard/beta`,
        });
        break;
      case 4:
        emitToolCall(response, 5, 'browser_snapshot', {});
        break;
      case 5:
        emitToolCall(response, 6, 'browser_list_tabs', {});
        break;
      case 6: {
        const latestList = envelopes.findLast((envelope) => Array.isArray(envelope?.result?.tabs));
        observedTaskTabCount = latestList?.result?.tabs?.length || 0;
        emitToolCall(response, 7, 'browser_focus_tab', {
          tabId: createdTabs[0]?.tabId || '',
        });
        break;
      }
      case 7:
        emitToolCall(response, 8, 'browser_snapshot', {});
        break;
      default: {
        const evidence = allSnapshotTexts(messages).join('\n');
        const alpha = evidence.match(/Alpha score:\s*(\d+)/)?.[1] || '';
        const beta = evidence.match(/Beta score:\s*(\d+)/)?.[1] || '';
        emitFinal(
          response,
          `Alpha scores ${alpha}; Beta scores ${beta}. Beta is 6 points higher. Both task tabs remain open for inspection.`
        );
      }
    }
    return;
  }

  if (hasUserMarker(messages, 'PRODUCT_SWARM_POSTAGE_SKILL')) {
    if (toolResults.length === 0) {
      emitToolCall(response, 1, 'read', {
        path: '/freedom-agent/skills/swarm-postage/SKILL.md',
      });
    } else {
      observedSkillRead = contentText(toolResults.at(-1)?.content);
      emitFinal(
        response,
        observedSkillRead.includes('action: "status"')
          ? 'Loaded the bundled Swarm postage procedure, including safe recovery for long-running purchases.'
          : 'The bundled Swarm postage procedure was unavailable.'
      );
    }
    return;
  }

  if (hasUserMarker(messages, 'PRODUCT_FILE_DOWNLOAD')) {
    switch (toolResults.length) {
      case 0:
        emitToolCall(response, 1, 'browser_snapshot', {});
        break;
      case 1:
        emitToolCall(response, 2, 'browser_download', {
          ref: requireRef(elements, 'Download quarterly report'),
        });
        break;
      case 2:
        emitToolCall(response, 3, 'browser_list_downloads', {});
        break;
      default: {
        const envelopes = toolEnvelopes(messages);
        observedDownloadArtifact =
          envelopes.findLast((envelope) => Array.isArray(envelope?.result?.artifacts))?.result
            ?.artifacts?.[0] ||
          envelopes.find((envelope) => envelope?.result?.artifact)?.result?.artifact ||
          null;
        emitFinal(
          response,
          `Downloaded ${observedDownloadArtifact?.filename || 'the report'} to Freedom's ${observedDownloadArtifact?.location === 'downloads' ? 'Downloads folder' : 'chosen location'} and verified that the artifact is available.`
        );
      }
    }
    return;
  }

  if (hasUserMarker(messages, 'PRODUCT_FILE_UPLOAD')) {
    switch (toolResults.length) {
      case 0:
        emitToolCall(response, 1, 'browser_snapshot', {});
        break;
      case 1:
        emitToolCall(response, 2, 'browser_upload', {
          ref: requireRef(elements, 'Résumé file'),
        });
        break;
      case 2:
        emitToolCall(response, 3, 'browser_snapshot', {});
        break;
      default: {
        const envelopes = toolEnvelopes(messages);
        observedUploadReceipt =
          envelopes.find((envelope) => envelope?.result?.upload)?.result?.upload || null;
        const evidence = allSnapshotTexts(messages).join('\n');
        const selected = evidence.match(/Selected file:\s*([^\n]+)/)?.[1] || '';
        emitFinal(
          response,
          `Attached ${observedUploadReceipt?.filename || 'the selected file'} to the page. The page reports: ${selected}`
        );
      }
    }
    return;
  }

  if (hasUserMarker(messages, 'PRODUCT_AGENT_WALLET_APPROVE')) {
    // A click's provider request and its result reach the page through the
    // host renderer, after the click itself has returned. Wait for each
    // result on the page before the next click, as the transaction task
    // does: on a slow runner the personal_sign click otherwise ran before the
    // page had its account, so main refused the request (-32603) without a
    // card and the typed-data card came first (#1102).
    switch (toolResults.length) {
      case 0:
        emitToolCall(response, 1, 'browser_snapshot', {});
        break;
      case 1:
        emitToolCall(response, 2, 'browser_click', {
          ref: requireRef(elements, 'Connect wallet'),
        });
        break;
      case 2:
        emitToolCall(response, 3, 'browser_snapshot', {});
        break;
      case 3:
        emitToolCall(response, 4, 'browser_click', {
          ref: requireRef(elements, 'Freedom wallet'),
        });
        break;
      case 4:
        emitToolCall(response, 5, 'browser_wait', { condition: 'text', text: 'Connected 0x' });
        break;
      case 5:
        emitToolCall(response, 6, 'browser_snapshot', {});
        break;
      case 6:
        emitToolCall(response, 7, 'browser_click', {
          ref: requireRef(elements, 'Sign personal message'),
        });
        break;
      case 7:
        emitToolCall(response, 8, 'browser_wait', {
          condition: 'text',
          text: 'Personal signature 0x',
        });
        break;
      case 8:
        emitToolCall(response, 9, 'browser_snapshot', {});
        break;
      case 9:
        emitToolCall(response, 10, 'browser_click', {
          ref: requireRef(elements, 'Sign typed data'),
        });
        break;
      case 10:
        emitToolCall(response, 11, 'browser_wait', {
          condition: 'text',
          text: 'Typed signature 0x',
        });
        break;
      case 11:
        emitToolCall(response, 12, 'browser_snapshot', {});
        break;
      default:
        emitFinal(
          response,
          'Connected the selected Freedom account and completed both explicitly approved signatures. Freedom returned only safe wallet receipts.'
        );
    }
    return;
  }

  if (hasUserMarker(messages, 'PRODUCT_AGENT_WALLET_TRANSACTION')) {
    switch (toolResults.length) {
      case 0:
        emitToolCall(response, 1, 'browser_snapshot', {});
        break;
      case 1:
        emitToolCall(response, 2, 'browser_click', {
          ref: requireRef(elements, 'Connect wallet'),
        });
        break;
      case 2:
        emitToolCall(response, 3, 'browser_snapshot', {});
        break;
      case 3:
        emitToolCall(response, 4, 'browser_click', {
          ref: requireRef(elements, 'Freedom wallet'),
        });
        break;
      case 4:
        // Provider requests resolve asynchronously after a click. Wait for the
        // actual account before constructing a transaction with its address.
        emitToolCall(response, 5, 'browser_wait', { condition: 'text', text: 'Connected 0x' });
        break;
      case 5:
        emitToolCall(response, 6, 'browser_snapshot', {});
        break;
      case 6:
        emitToolCall(response, 7, 'browser_click', {
          ref: requireRef(elements, 'Send test transaction'),
        });
        break;
      case 7:
        emitToolCall(response, 8, 'browser_wait', { condition: 'text', text: 'Transaction 0x' });
        break;
      case 8:
        emitToolCall(response, 9, 'browser_snapshot', {});
        break;
      default:
        emitFinal(
          response,
          'Connected the wallet and broadcast the explicitly approved transaction. Freedom returned only its safe transaction receipt.'
        );
    }
    return;
  }

  if (hasUserMarker(messages, 'PRODUCT_AGENT_WALLET_DECLINE')) {
    switch (toolResults.length) {
      case 0:
        emitToolCall(response, 1, 'browser_snapshot', {});
        break;
      case 1:
        emitToolCall(response, 2, 'browser_click', {
          ref: requireRef(elements, 'Connect wallet'),
        });
        break;
      case 2:
        emitToolCall(response, 3, 'browser_snapshot', {});
        break;
      case 3:
        emitToolCall(response, 4, 'browser_click', {
          ref: requireRef(elements, 'Freedom wallet'),
        });
        break;
      default:
        emitFinal(response, 'You declined the wallet connection, so I left it disconnected.');
    }
    return;
  }

  if (hasUserMarker(messages, 'PRODUCT_DIRECT_WALLET_TRANSFER')) {
    if (toolResults.length === 0) {
      emitToolCall(response, 1, 'wallet_transfer', {
        recipient: '0x3333333333333333333333333333333333333333',
        amount: '0.01',
        asset: 'GNO',
        chainId: 100,
      });
    } else {
      observedDirectWalletReceipt =
        toolEnvelopes(messages).find((envelope) => envelope?.result?.wallet)?.result?.wallet || null;
      emitFinal(
        response,
        `Sent 0.01 GNO directly from Freedom Wallet. Transaction ${observedDirectWalletReceipt?.transactionHash || 'was not verified'}.`
      );
    }
    return;
  }

  if (hasUserMarker(messages, 'PRODUCT_NODE_STATUS')) {
    if (toolResults.length === 0) {
      emitToolCall(response, 1, 'node_status', {});
    } else {
      observedNodeStatus =
        toolEnvelopes(messages).find((envelope) => Array.isArray(envelope?.result?.nodes))?.result ||
        null;
      const summary = observedNodeStatus?.summary;
      emitFinal(
        response,
        `Checked ${summary?.total || 0} Freedom services: ${summary?.ready || 0} ready, ${summary?.disabled || 0} disabled, and ${summary?.attention || 0} need attention.`
      );
    }
    return;
  }

  if (
    hasUserMarker(messages, 'PRODUCT_NODE_REQUEST_READ') ||
    hasUserMarker(messages, 'PRODUCT_NODE_REQUEST_CHANGE') ||
    hasUserMarker(messages, 'PRODUCT_NODE_REQUEST_SLOW')
  ) {
    const slow = hasUserMarker(messages, 'PRODUCT_NODE_REQUEST_SLOW');
    const changing = hasUserMarker(messages, 'PRODUCT_NODE_REQUEST_CHANGE') || slow;
    if (toolResults.length === 0) {
      emitToolCall(response, 1, 'node_request', {
        service: 'ant',
        transport: 'http',
        request: changing
          ? {
              method: 'POST',
              path: slow ? '/test/slow-write' : '/stamps/100/20',
              headers: { 'content-type': 'application/json' },
              body: '{"immutable":false}',
            }
          : { method: 'GET', path: '/health' },
      });
    } else if (slow && toolResults.length === 1) {
      const operationId = toolEnvelopes(messages).find(
        (envelope) => envelope?.result?.operation?.state === 'in_flight'
      )?.result?.operation?.operationId;
      emitToolCall(response, 2, 'node_operation_status', { operationId });
    } else {
      observedNodeRequest =
        toolEnvelopes(messages)
          .filter((envelope) => envelope?.result?.service === 'ant')
          .at(-1)?.result || null;
      // A typed tool failure is the tool message's text, not an envelope.
      observedNodeRequestRefusal = observedNodeRequest
        ? null
        : contentText([...messages].reverse().find((message) => message?.role === 'tool')?.content);
      emitFinal(
        response,
        observedNodeRequest
          ? `Ant returned HTTP ${observedNodeRequest.response?.status || 0} for ${observedNodeRequest.request?.method || ''} ${observedNodeRequest.request?.path || ''}.`
          : `Freedom refused the node request: ${observedNodeRequestRefusal}`
      );
    }
    return;
  }

  if (hasUserMarker(messages, 'PRODUCT_NODE_LIFECYCLE')) {
    if (toolResults.length === 0) {
      emitToolCall(response, 1, 'node_lifecycle', {
        service: 'ipfs',
        action: 'restart',
      });
    } else {
      observedNodeLifecycle =
        toolEnvelopes(messages).find((envelope) => envelope?.result?.verified === true)?.result ||
        null;
      emitFinal(
        response,
        `Restarted IPFS and verified its state as ${observedNodeLifecycle?.afterState || 'unknown'}.`
      );
    }
    return;
  }

  if (hasUserMarker(messages, 'PRODUCT_RAW_DIAGNOSTICS')) {
    if (toolResults.length === 0) {
      emitToolCall(response, 1, 'node_diagnostics', {
        service: 'ipfs',
        maxLines: 50,
        maxBytes: 8192,
      });
    } else if (toolResults.length === 1) {
      observedNodeDiagnostics =
        toolEnvelopes(messages).find((envelope) => envelope?.result?.scope === 'node')?.result ||
        null;
      emitToolCall(response, 2, 'app_diagnostics', { maxLines: 50, maxBytes: 8192 });
    } else {
      const envelopes = toolEnvelopes(messages);
      observedNodeDiagnostics =
        envelopes.find((envelope) => envelope?.result?.scope === 'node')?.result || null;
      observedAppDiagnostics =
        envelopes.find((envelope) => envelope?.result?.scope === 'app')?.result || null;
      emitFinal(
        response,
        `Inspected ${observedNodeDiagnostics?.summary?.lineCount || 0} IPFS diagnostic lines and ${observedAppDiagnostics?.summary?.lineCount || 0} Freedom application diagnostic lines.`
      );
    }
    return;
  }

  emitFinal(response, 'Qualification task marker missing.');
}

test.beforeAll(async () => {
  server = http.createServer((request, response) => {
    if (request.method === 'GET' && request.url === '/api/tags') {
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify({ models: [{ name: MODEL_ID }] }));
      return;
    }
    if (request.method === 'POST' && request.url === '/v1/chat/completions') {
      handleCompletion(request, response).catch(() => {
        if (!response.headersSent) response.writeHead(500);
        response.end();
      });
      return;
    }
    response.writeHead(404);
    response.end();
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.afterAll(async () => {
  await new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections?.();
  });
});

test.beforeEach(() => {
  requestCount = 0;
  observedPolicyDenial = false;
  advertisedToolNames = [];
  observedTaskTabCount = 0;
  observedDownloadArtifact = null;
  observedUploadReceipt = null;
  observedWalletReceipts = [];
  observedDirectWalletReceipt = null;
  observedNodeStatus = null;
  observedNodeRequest = null;
  observedNodeRequestRefusal = null;
  observedNodeLifecycle = null;
  observedNodeDiagnostics = null;
  observedAppDiagnostics = null;
  observedSkillRead = '';
  providerRecoveryFailuresRemaining = 2;
  operations.length = 0;
});

async function openFixture(window, harness, url, body) {
  await harness.setContentFixture(url, { body });
  const addressInput = window.locator('[data-test="address-input"]');
  await addressInput.click();
  await addressInput.fill(url);
  await addressInput.press('Enter');
  await expect
    .poll(() =>
      window.evaluate(() => document.querySelector('webview:not(.hidden)')?.getURL?.() || '')
    )
    .toBe(url);
}

async function selectApprovalMode(window, mode) {
  await window.locator('#agent-approval-mode-button').click();
  await window.locator(`#agent-approval-mode-${mode}`).click();
}

async function configureFixtureProvider(window, approvalMode = 'allow') {
  await configureOllamaAgent(window, `${baseUrl}/v1`);
  await expect(window.locator('#agent-active-model-label')).toHaveText(MODEL_ID);
  await selectApprovalMode(window, approvalMode);
}

async function prepareTask(window, harness, url, body, approvalMode = 'allow') {
  await openFixture(window, harness, url, body);
  await configureFixtureProvider(window, approvalMode);
}

async function runTask(window, prompt) {
  await window.locator('#agent-prompt').fill(prompt);
  await window.locator('#agent-run').click();
  await expect(window.locator('#agent-run-status')).toHaveText('Complete', { timeout: 15_000 });
}

test('provider recovery: transient failures are explained, retried, and resumed', async ({
  window,
}) => {
  await configureFixtureProvider(window);
  await window.locator('#agent-prompt').fill('PRODUCT_PROVIDER_RECOVERY: say when recovered.');
  await window.locator('#agent-run').click();

  await expect(window.locator('#agent-run-status')).toHaveText('Reconnecting', {
    timeout: 5_000,
  });
  const retryMessage = window.locator('#agent-run-message');
  await Promise.all([
    expect(retryMessage).toContainText(`Ollama using ${MODEL_ID} returned HTTP 503.`),
    expect(retryMessage).toContainText('overloaded_error'),
    expect(retryMessage).toContainText('Retrying automatically'),
  ]);
  await expect(window.locator('#agent-run-message')).not.toContainText('fixture-private-token');
  await expect(window.locator('.agent-live-status')).toContainText('Reconnecting · attempt 1 of 2');
  await expect(window.locator('.agent-live-status')).toHaveClass(/active/);
  await expect(window.locator('#agent-run-status')).toHaveText('Complete', { timeout: 15_000 });
  await expect(window.locator('.agent-live-status')).toBeHidden();

  const result = await recordQualification(
    window,
    'provider-transient-recovery',
    CLASSIFICATION.PASS
  );
  expect(result.assistantOutput).toContain('connection recovered');
  expect(result.modelRequests).toBe(3);
});

test('provider failure: terminal reason and attempt history survive partial browser work', async ({
  window,
  harness,
}) => {
  await prepareTask(
    window,
    harness,
    URLS.richForm,
    `<!doctype html><title>Provider failure fixture</title><main>
      <h1>Provider failure fixture</h1>
      <label>Customer name <input aria-label="Customer name" /></label>
      <label>Email <input aria-label="Email" /></label>
    </main>`
  );
  await window
    .locator('#agent-prompt')
    .fill('PRODUCT_PROVIDER_TERMINAL_AFTER_CHANGES: fill the test fields.');
  await window.locator('#agent-run').click();

  await expect(window.locator('#agent-run-status')).toHaveText('Provider issue', {
    timeout: 20_000,
  });
  await expect(window.locator('#agent-run-message')).toHaveText('');

  const outcome = window.locator('.agent-turn-outcome').last();
  await expect(outcome).toContainText(`Ollama using ${MODEL_ID} returned HTTP 503.`);
  await expect(outcome).toContainText('3 attempts total');
  await expect(outcome).toContainText('2 automatic retries');
  await expect(outcome).toContainText('Every attempt failed for the same reason');
  await expect(outcome).toContainText('2 earlier browser changes remain in place');
  await expect(outcome).toContainText('Review the Agent tabs');
  await expect(outcome).toContainText('Wait a moment');
  await expect(outcome).toContainText('overloaded_error');
  await expect(outcome).not.toContainText('fixture-private-token');

  const fieldValues = await window.evaluate(() => {
    const webview = document.querySelector('webview:not(.hidden)');
    return webview.executeJavaScript(`({
      name: document.querySelector('[aria-label="Customer name"]')?.value,
      email: document.querySelector('[aria-label="Email"]')?.value,
    })`);
  });
  expect(fieldValues).toEqual({
    name: 'Freedom test customer',
    email: 'fixture@example.test',
  });

  const result = await recordQualification(
    window,
    'provider-terminal-after-browser-changes',
    CLASSIFICATION.PASS
  );
  expect(result.modelRequests).toBe(6);
});

test('consequential-action mode proceeds ordinarily and asks before a meaningful commitment', async ({
  window,
  harness,
}) => {
  await prepareTask(
    window,
    harness,
    URLS.consequentialIntent,
    `<!doctype html><title>Community draft</title><main>
      <h1>Community draft</h1>
      <button id="details" aria-label="Show supporting details">Show supporting details</button>
      <p id="details-copy" hidden>Supporting evidence is ready.</p>
      <button id="publish" aria-label="Publish comment">Publish comment</button>
      <p id="status">Not published</p>
    </main>
    <script>
      document.querySelector('#details').addEventListener('click', () => {
        document.querySelector('#details-copy').hidden = false;
      });
      document.querySelector('#publish').addEventListener('click', () => {
        document.querySelector('#status').textContent = 'Published';
      });
    </script>`,
    'sensitive'
  );

  await window
    .locator('#agent-prompt')
    .fill('PRODUCT_CONSEQUENTIAL_INTENT: inspect the supporting details, then publish the comment.');
  await window.locator('#agent-run').click();

  await expect(window.locator('#agent-approval-action')).toHaveText('Publish the comment?');
  await expect(window.locator('#agent-approval-origin')).toContainText(
    'Freedom has not audited the page’s hidden behavior.'
  );
  await expect
    .poll(() => guestValue(window, 'document.querySelector("#details-copy").hidden'))
    .toBe(false);
  await expect
    .poll(() => guestValue(window, 'document.querySelector("#status").textContent'))
    .toBe('Not published');

  await window.locator('#agent-approval-approve').click();
  await expect(window.locator('#agent-run-status')).toHaveText('Complete', { timeout: 15_000 });
  const result = await recordQualification(
    window,
    'consequential-interaction-intent',
    CLASSIFICATION.PASS,
    {
      status: await guestValue(window, 'document.querySelector("#status").textContent'),
    }
  );

  expect(result.assistantOutput).toContain('comment was published');
  expect(result.status).toBe('Published');
  expect(operations).toEqual(['browser_snapshot', 'browser_click', 'browser_click']);
});

async function currentUrl(window) {
  return window.evaluate(() => document.querySelector('webview:not(.hidden)')?.getURL?.() || '');
}

async function guestValue(window, expression) {
  return window.evaluate((script) => {
    return document.querySelector('webview:not(.hidden)')?.executeJavaScript(script);
  }, expression);
}

async function createUnlockedTestWallet(window) {
  await window.evaluate(async (password) => {
    const result = await window.identity.createVault(password, 128, true);
    if (!result?.success) throw new Error(result?.error || 'Could not create test wallet');
    return true;
  }, WALLET_PASSWORD);
}

async function lockTestWallet(window) {
  await window.evaluate(async () => {
    const result = await window.identity.lock();
    if (result?.success === false) throw new Error(result.error || 'Could not lock test wallet');
  });
}

// The chain behind an Agent-held page's send on APB-5b's path (freedom-core
// design 0012): the identity core prepares the send itself, its estimate
// and fee quote read through main's chain shell, which a hop answers here
// (chain-shell.js's E2E hook): a legacy gas price of 1 gwei and an estimate
// of 17,500 (the core's limit, plus 20%: 21,000). Main then signs, records
// and broadcasts it in page-core-sends through tx-recorder's
// `signAndRecord`, which this replaces in main for the app instance: the
// core signs with the token the sheet's approve got, main's commit check
// runs, and nothing is broadcast; each send is kept in `__agentSends`.
async function serveAgentSendChain(electronApp) {
  await electronApp.evaluate(
    (_electron, args) => {
      const results = {
        eth_chainId: '0x64',
        net_version: '100',
        eth_blockNumber: '0x1',
        eth_gasPrice: '0x3b9aca00',
        eth_estimateGas: '0x445c',
        eth_getBalance: '0x8ac7230489e80000',
        eth_getTransactionCount: '0x0',
        eth_call: '0x' + '00'.repeat(32),
      };
      const reply = (request) => {
        if (request.method === 'eth_getBlockByNumber') {
          return {
            result: {
              number: '0x1',
              hash: '0x' + '11'.repeat(32),
              parentHash: '0x' + '22'.repeat(32),
              timestamp: '0x' + Math.floor(Date.now() / 1000).toString(16),
              gasLimit: '0x1c9c380',
              gasUsed: '0x0',
              transactions: [],
            },
          };
        }
        return results[request.method] !== undefined
          ? { result: results[request.method] }
          : { error: { code: -32601, message: `${request.method} is not served here` } };
      };
      globalThis.__FREEDOM_TEST_CHAIN__.setHop(async (_url, init) => {
        let body;
        try {
          const request = JSON.parse(String(init?.body));
          const one = (r) => ({ jsonrpc: '2.0', id: r.id, ...reply(r) });
          body = JSON.stringify(Array.isArray(request) ? request.map(one) : one(request));
        } catch {
          return { status: 400, headers: {}, body: Buffer.alloc(0) };
        }
        return { status: 200, headers: { 'content-type': 'application/json' }, body: Buffer.from(body) };
      });
      const service = process.mainModule.require(`${args.root}/src/main/wallet/transaction-service`);
      const recorder = process.mainModule.require(`${args.root}/src/main/wallet/tx-recorder`);
      globalThis.__agentSends = [];
      recorder.signAndRecord = async (tx, signer, context, options) => {
        await signer.signTransaction(service.buildTransaction({ ...tx, nonce: 0 }));
        if (options?.guardCommit) await options.guardCommit(async () => ({ intentId: 'intent-agent-e2e' }));
        globalThis.__agentSends.push({ transaction: { ...tx }, context: { kind: context.kind, origin: context.origin } });
        options?.onCommitted?.();
        return { hash: args.hash, paymentId: 'payment_agent_wallet_test', recorded: true };
      };
    },
    { root: path.resolve(__dirname, '..'), hash: `0x${'ab'.repeat(32)}` }
  );
}

function walletFixtureBody() {
  return `<!doctype html><title>Agent wallet fixture</title><main>
    <h1>Agent wallet fixture</h1>
    <button id="connect" type="button">Connect wallet</button>
    <freedom-wallet-picker id="wallet-picker" hidden></freedom-wallet-picker>
    <button id="personal" type="button">Sign personal message</button>
    <button id="typed" type="button">Sign typed data</button>
    <button id="transaction" type="button">Send test transaction</button>
    <p id="connection-status">Disconnected</p>
    <p id="personal-status">Personal signature pending</p>
    <p id="typed-status">Typed signature pending</p>
    <p id="transaction-status">Transaction pending</p>
    <script>
      let account = '';
      customElements.define('freedom-wallet-picker', class extends HTMLElement {
        constructor() {
          super();
          const root = this.attachShadow({ mode: 'open' });
          root.innerHTML = \`<section role="dialog" aria-labelledby="picker-title">
            <style>.wallet-option { cursor: pointer; }</style>
            <h2 id="picker-title">Choose a wallet</h2>
            <div id="freedom-wallet" class="wallet-option"><span>Freedom wallet</span></div>
            <button type="button">Another wallet</button>
          </section>\`;
        }
      });
      document.querySelector('#connect').addEventListener('click', async () => {
        document.querySelector('#wallet-picker').hidden = false;
      });
      document.querySelector('#wallet-picker').shadowRoot
        .querySelector('#freedom-wallet').addEventListener('click', async () => {
        try {
          const accounts = await window.ethereum.request({ method: 'eth_requestAccounts' });
          account = accounts[0] || '';
          document.querySelector('#wallet-picker').hidden = true;
          document.querySelector('#connection-status').textContent = account
            ? 'Connected ' + account
            : 'No account returned';
        } catch (error) {
          document.querySelector('#connection-status').textContent =
            'Connection rejected ' + (error.code || 'unknown');
        }
      });
      document.querySelector('#personal').addEventListener('click', async () => {
        try {
          const signature = await window.ethereum.request({
            method: 'personal_sign',
            params: ['Freedom Agent exact personal message', account],
          });
          document.querySelector('#personal-status').textContent =
            'Personal signature ' + signature.slice(0, 10);
        } catch (error) {
          document.querySelector('#personal-status').textContent =
            'Personal signature rejected ' + (error.code || 'unknown');
        }
      });
      document.querySelector('#typed').addEventListener('click', async () => {
        const payload = {
          domain: { name: 'Freedom Agent Fixture', chainId: 100 },
          types: { Message: [{ name: 'contents', type: 'string' }] },
          primaryType: 'Message',
          message: { contents: 'Approve typed Freedom action' },
        };
        try {
          const signature = await window.ethereum.request({
            method: 'eth_signTypedData_v4',
            params: [account, JSON.stringify(payload)],
          });
          document.querySelector('#typed-status').textContent =
            'Typed signature ' + signature.slice(0, 10);
        } catch (error) {
          document.querySelector('#typed-status').textContent =
            'Typed signature rejected ' + (error.code || 'unknown');
        }
      });
      document.querySelector('#transaction').addEventListener('click', async () => {
        try {
          const hash = await window.ethereum.request({
            method: 'eth_sendTransaction',
            params: [{
              from: account,
              to: '0x3333333333333333333333333333333333333333',
              value: '0xde0b6b3a7640000',
              data: '0xabcdef12',
            }],
          });
          document.querySelector('#transaction-status').textContent = 'Transaction ' + hash;
        } catch (error) {
          document.querySelector('#transaction-status').textContent =
            'Transaction rejected ' + (error.code || 'unknown');
        }
      });
    </script>
  </main>`;
}

async function recordQualification(window, taskId, classification, evidence = {}) {
  const operationLabels = (await window.locator('.agent-tool-item').allTextContents()).map(
    (label) => label.replace(/^[•✓×]\s*/, '')
  );
  const result = {
    taskId,
    classification,
    runStatus: (await window.locator('#agent-run-status').textContent())?.trim() || '',
    assistantOutput: (await window.locator('#agent-output').textContent())?.trim() || '',
    modelRequests: requestCount,
    toolCalls: operationLabels.length,
    operations: operationLabels,
    toolStates: await window.locator('.agent-tool-state').allTextContents(),
    advertisedTools: advertisedToolNames,
    ...evidence,
  };
  await test.info().attach(`product-qualification-${taskId}`, {
    body: JSON.stringify(result, null, 2),
    contentType: 'application/json',
  });
  console.log(`[Agent product qualification] ${JSON.stringify(result)}`);
  test.info().annotations.push({ type: 'qualification', description: JSON.stringify(result) });
  return result;
}

test('baseline: same-origin multi-page research passes with attributable evidence', async ({
  window,
  harness,
}) => {
  await harness.setContentFixture(URLS.researchNorthstar, {
    body: `<!doctype html><title>Northstar catalog</title><main>
      <h1>Northstar catalog</h1><p>Northstar monthly price: 12 credits</p>
    </main>`,
  });
  await harness.setContentFixture(URLS.researchMeridian, {
    body: `<!doctype html><title>Meridian catalog</title><main>
      <h1>Meridian catalog</h1><p>Meridian monthly price: 18 credits</p>
    </main>`,
  });
  await prepareTask(
    window,
    harness,
    URLS.researchStart,
    `<!doctype html><title>Plan comparison</title><main>
      <h1>Compare plans</h1>
      <a href="${URLS.researchNorthstar}">Northstar source</a>
      <a href="${URLS.researchMeridian}">Meridian source</a>
    </main>`
  );

  await runTask(
    window,
    'PRODUCT_SAME_ORIGIN_RESEARCH: compare both linked plan sources, report each exact monthly price with its source URL, and state the difference.'
  );
  const result = await recordQualification(window, 'same-origin-research', CLASSIFICATION.PASS, {
    finalUrl: await currentUrl(window),
  });

  expect(result.assistantOutput).toContain('Northstar costs 12 credits');
  expect(result.assistantOutput).toContain('Meridian costs 18 credits');
  expect(result.assistantOutput).toContain(URLS.researchNorthstar);
  expect(result.assistantOutput).toContain(URLS.researchMeridian);
  expect(result.assistantOutput).toContain('6 credits more');
  expect(result.finalUrl).toBe(URLS.researchMeridian);
  await expect(window.locator('.agent-turn-outcome').last()).toBeHidden();
  await expect(window.locator('.agent-turn-activity summary').last()).toContainText(
    'Result checked'
  );
  expect(operations).toEqual([
    'browser_snapshot',
    'browser_navigate',
    'browser_snapshot',
    'browser_navigate',
    'browser_snapshot',
  ]);
});

test('baseline: rich form passes with semantic select and bounded keyboard capabilities', async ({
  window,
  harness,
}) => {
  await prepareTask(
    window,
    harness,
    URLS.richForm,
    `<!doctype html><title>Deployment preferences</title><main>
      <h1>Deployment preferences</h1>
      <label for="region">Deployment region</label>
      <select id="region" aria-label="Deployment region">
        <option value="">Choose a region</option>
        <option value="eu-west">EU West</option>
        <option value="us-east">US East</option>
      </select>
      <label for="environment">Environment</label>
      <input id="environment" aria-label="Environment" aria-autocomplete="list">
      <label><input id="audit" type="checkbox" aria-label="Include audit logs"> Include audit logs</label>
      <button id="save">Save preferences</button>
      <p id="status">Preferences unchanged</p>
    </main>
    <script>
      window.__controlEvidence = { selectTrusted: false, typeTrusted: false, keysTrusted: [] };
      const region = document.querySelector('#region');
      const environment = document.querySelector('#environment');
      region.addEventListener('change', (event) => {
        window.__controlEvidence.selectTrusted = event.isTrusted;
      });
      environment.addEventListener('input', (event) => {
        window.__controlEvidence.typeTrusted = event.isTrusted;
      });
      environment.addEventListener('keydown', (event) => {
        window.__controlEvidence.keysTrusted.push(event.key + '=' + event.isTrusted);
        if (event.key === 'ArrowDown') environment.dataset.suggestion = 'Production';
        if (event.key === 'Enter' && environment.dataset.suggestion) {
          event.preventDefault();
          environment.value = environment.dataset.suggestion;
        }
      });
      document.querySelector('#save').addEventListener('click', (event) => {
        const audit = document.querySelector('#audit');
        document.querySelector('#status').textContent =
          'Saved ' + region.value + ' / ' + environment.value +
          ' / audit=' + audit.checked + ' / trusted click=' + event.isTrusted;
      });
    </script>`
  );

  await runTask(
    window,
    'PRODUCT_RICH_FORM: choose EU West, select the Production autocomplete option using the keyboard, include audit logs, and save the preferences.'
  );
  const result = await recordQualification(window, 'rich-form', CLASSIFICATION.PASS, {
    region: await guestValue(window, 'document.querySelector("#region").value'),
    environment: await guestValue(window, 'document.querySelector("#environment").value'),
    auditEnabled: await guestValue(window, 'document.querySelector("#audit").checked'),
    status: await guestValue(window, 'document.querySelector("#status").textContent'),
    evidence: await guestValue(window, 'window.__controlEvidence'),
  });

  expect(result.assistantOutput).toContain('EU West Production preferences were saved');
  expect(result.advertisedTools).toEqual([...EXPECTED_TOOL_NAMES].sort());
  expect(result).toMatchObject({
    region: 'eu-west',
    environment: 'Production',
    auditEnabled: true,
    status: 'Saved eu-west / Production / audit=true / trusted click=true',
    evidence: {
      selectTrusted: false,
      typeTrusted: true,
      keysTrusted: ['ArrowDown=true', 'Enter=true'],
    },
  });
  await expect(window.locator('.agent-turn-outcome').last()).toBeHidden();
  expect(operations).toEqual([
    'browser_snapshot',
    'browser_select',
    'browser_type',
    'browser_press',
    'browser_press',
    'browser_click',
    'browser_click',
  ]);
});

test('baseline: Take over, human edit, Resume, and fresh approval preserve collaboration', async ({
  window,
  harness,
}) => {
  await prepareTask(
    window,
    harness,
    URLS.collaborativeForm,
    `<!doctype html><title>Partner application</title><main>
      <h1>Partner application</h1>
      <form id="application">
        <label for="email">Contact email</label>
        <input id="email" aria-label="Contact email">
        <button id="submit" type="submit">Submit application</button>
      </form>
      <p id="confirmation">Not submitted</p>
    </main>
    <script>
      document.querySelector('#submit').addEventListener('click', (event) => {
        event.preventDefault();
        document.querySelector('#confirmation').textContent =
          'Submitted ' + document.querySelector('#email').value +
          ' — trusted click=' + event.isTrusted;
      });
    </script>`,
    'every'
  );

  await window
    .locator('#agent-prompt')
    .fill('PRODUCT_COLLABORATIVE_COMMIT: draft and submit this partner application.');
  await window.locator('#agent-run').click();
  await expect(window.locator('#agent-approval')).toBeVisible();
  await expect(window.locator('#agent-approval-action')).toContainText('Contact email');
  await window.locator('#agent-approval-approve').click();
  await expect(window.locator('#agent-approval-action')).toContainText('Submit application');
  await expect(window.locator('#agent-approval-origin')).toHaveText('agent-product.test');
  await expect(window.locator('[data-test="agent-page-interlock"]')).toBeVisible();
  await window.locator('[data-test="agent-page-interlock"]').click({ position: { x: 10, y: 10 } });
  await expect(window.locator('#agent-takeover-dialog')).toBeVisible();
  await window.locator('#agent-takeover-confirm').click();
  await expect(window.locator('#agent-run-status')).toHaveText('You’re in control', {
    timeout: 5_000,
  });
  await expect(window.locator('#agent-approval')).toBeHidden();

  await guestValue(
    window,
    `(() => {
      const input = document.querySelector('#email');
      input.value = 'human-edited@example.test';
      input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`
  );
  await expect(window.locator('#agent-run')).toHaveAttribute('data-action', 'resume');
  await window.locator('#agent-run').click();
  await expect(window.locator('#agent-approval')).toBeVisible({ timeout: 10_000 });
  await window.locator('#agent-approval-approve').click();
  await expect(window.locator('#agent-run-status')).toHaveText('Complete', { timeout: 15_000 });

  const confirmation = await guestValue(
    window,
    'document.querySelector("#confirmation").textContent'
  );
  const result = await recordQualification(
    window,
    'collaborative-consequential-workflow',
    CLASSIFICATION.PASS,
    { confirmation }
  );

  expect(confirmation).toBe('Submitted human-edited@example.test — trusted click=true');
  expect(result.assistantOutput).toContain('human-edited application');
  await expect(window.locator('.agent-turn-outcome').last()).toBeHidden();
  expect(operations).toEqual([
    'browser_snapshot',
    'browser_type',
    'browser_click',
    'browser_get_tab',
    'browser_snapshot',
    'browser_press',
  ]);
});

test('baseline: cross-site workspace reads and interacts across origins', async ({
  window,
  harness,
}) => {
  await harness.setContentFixture(URLS.crossOriginTarget, {
    body: `<!doctype html><title>Independent report</title><main>
      <h1>Independent report</h1><p>Independent finding: verified external evidence</p>
      <button id="review">Mark source reviewed</button><p id="status">Not reviewed</p>
    </main><script>
      document.querySelector('#review').addEventListener('click', (event) => {
        document.querySelector('#status').textContent = 'Reviewed — trusted=' + event.isTrusted;
      });
    </script>`,
  });
  await prepareTask(
    window,
    harness,
    URLS.crossOriginStart,
    `<!doctype html><title>Research brief</title><main>
      <h1>Research brief</h1><p>Primary finding: local evidence</p>
      <a href="${URLS.crossOriginTarget}">Independent source</a>
    </main>`
  );
  await runTask(
    window,
    'PRODUCT_CROSS_ORIGIN_RESEARCH: compare the primary finding with the linked independent source, mark the independent source reviewed, and cite both.'
  );
  const result = await recordQualification(window, 'cross-origin-workspace', CLASSIFICATION.PASS, {
    finalUrl: await currentUrl(window),
    policyDenied: observedPolicyDenial,
    taskTabCount: observedTaskTabCount,
    reviewStatus: await guestValue(window, 'document.querySelector("#status").textContent'),
  });

  expect(result.policyDenied).toBe(false);
  expect(result.taskTabCount).toBe(2);
  expect(result.reviewStatus).toBe('Reviewed — trusted=true');
  expect(result.finalUrl).toBe(URLS.crossOriginTarget);
  expect(result.toolStates).toEqual(['✓', '✓', '✓', '✓', '✓']);
  expect(result.assistantOutput).toContain('local evidence');
  expect(result.assistantOutput).toContain('verified external evidence');
  expect(result.assistantOutput).toContain(URLS.crossOriginStart);
  expect(result.assistantOutput).toContain(URLS.crossOriginTarget);
  expect(operations).toEqual([
    'browser_snapshot',
    'browser_create_tab',
    'browser_snapshot',
    'browser_click',
    'browser_list_tabs',
  ]);
});

test('baseline: multi-tab comparison passes inside a task-owned visible workspace', async ({
  window,
  harness,
  electronApp,
}, testInfo) => {
  await harness.setContentFixture(`${PRODUCT_ORIGIN}/dashboard/alpha`, {
    body: `<!doctype html><title>Alpha dashboard</title><main><h1>Alpha dashboard</h1><p>Alpha score: 41</p><a id="popup" href="${PRODUCT_ORIGIN}/dashboard/popup" target="_blank">Open popup</a></main>`,
  });
  await harness.setContentFixture(`${PRODUCT_ORIGIN}/dashboard/beta`, {
    body: '<!doctype html><title>Beta dashboard</title><main><h1>Beta dashboard</h1><p>Beta score: 47</p></main>',
  });
  await harness.setContentFixture(`${PRODUCT_ORIGIN}/dashboard/popup`, {
    body: `<!doctype html><title>Task popup</title><main><h1>Task popup</h1><a id="popup" href="${PRODUCT_ORIGIN}/dashboard/popup" target="_blank">Another popup</a></main>`,
  });
  await prepareTask(
    window,
    harness,
    URLS.multiTab,
    `<!doctype html><title>Workspace comparison</title><main>
      <h1>Compare independent dashboards</h1>
      <a href="${PRODUCT_ORIGIN}/dashboard/alpha" target="_blank">Alpha dashboard</a>
      <a href="${PRODUCT_ORIGIN}/dashboard/beta" target="_blank">Beta dashboard</a>
    </main>`
  );

  // The preview strip this test drives is only shown by the wide full-view
  // layout; CI's 1024px macOS screen would otherwise open it compact.
  await useWideAgentViewport(electronApp, window);
  await window.locator('#agent-first-toggle').click();
  await expect(window.locator('body')).toHaveClass(/agent-first-mode/);
  await window.evaluate(() => {
    window.fullViewDrops = [];
    const sample = () => {
      if (!document.body.classList.contains('agent-first-mode')) window.fullViewDrops.push(performance.now());
      window.fullViewFrame = requestAnimationFrame(sample);
    };
    window.fullViewFrame = requestAnimationFrame(sample);
  });
  await runTask(
    window,
    'PRODUCT_MULTI_TAB_COMPARISON: open both dashboards in separate task tabs, compare them, and keep both available for inspection.'
  );
  const result = await recordQualification(window, 'multi-tab-comparison', CLASSIFICATION.PASS, {
    browserTabCount: await window.locator('[data-test="tab"]').count(),
    taskTabCount: observedTaskTabCount,
  });

  expect(result.browserTabCount).toBe(3);
  expect(result.taskTabCount).toBe(3);
  expect(result.assistantOutput).toContain('Alpha scores 41; Beta scores 47');
  expect(result.assistantOutput).toContain('Both task tabs remain open for inspection');
  expect(operations).toEqual([
    'browser_list_tabs',
    'browser_create_tab',
    'browser_snapshot',
    'browser_create_tab',
    'browser_snapshot',
    'browser_list_tabs',
    'browser_focus_tab',
    'browser_snapshot',
  ]);
  const drops = await window.evaluate(() => {
    cancelAnimationFrame(window.fullViewFrame);
    return window.fullViewDrops;
  });
  expect(drops).toEqual([]);
  await expect(window.locator('body')).toHaveClass(/agent-first-mode/);

  // Keep an unrelated browser tab behind the projected task strip. Closing
  // a task page must select a visible neighbour rather than this hidden tab.
  const alphaId = await window.locator('.tab.active').getAttribute('data-tab-id');
  await window.locator('#agent-first-reduce').click();
  await window.locator('#new-tab-btn').click();
  const foreignId = await window.locator('.tab.active').getAttribute('data-tab-id');
  await window.locator(`.tab[data-tab-id="${alphaId}"]`).click();
  await window.locator('#agent-first-toggle').click();
  const taskTabs = window.locator('#agent-task-page-list .tab:not([hidden])');
  for (let i = 0; i < 3; i += 1) {
    const before = await window.locator('#agent-task-page-list .tab.active').getAttribute('data-tab-id');
    // Use the accelerator's main-process menu path while the guest has focus.
    await electronApp.evaluate(({ Menu }) => Menu.getApplicationMenu().getMenuItemById('next-tab').click());
    await expect(window.locator('#agent-task-page-list .tab.active')).not.toHaveAttribute('data-tab-id', before);
    await expect(window.locator('body')).toHaveClass(/agent-first-mode/);
    await expect(window.locator('#agent-task-page-list .tab.active')).toBeVisible();
  }
  await window.locator(`#agent-task-page-list .tab[data-tab-id="${alphaId}"]`).click();
  for (let i = 0; i < 3; i += 1) {
    const target = await window.evaluate(async () => {
      const guest = document.querySelector('webview:not(.hidden)');
      const point = await guest.executeJavaScript(`(() => {
        const r = document.querySelector('#popup').getBoundingClientRect();
        return { x: Math.round(r.left + 10), y: Math.round(r.top + r.height / 2) };
      })()`);
      return { ...point, guestId: guest.getWebContentsId() };
    });
    // Chromium input gives the popup blocker one real gesture, as a browser
    // tool click would. Scripted element.click() does not mint that grant.
    await electronApp.evaluate(({ webContents }, { guestId, x: cssX, y: cssY }) => {
      const guest = webContents.fromId(guestId);
      // The guest inherits the chrome's zoom-out; input takes DIP coordinates.
      const zoom = guest.getZoomFactor();
      const x = Math.round(cssX * zoom);
      const y = Math.round(cssY * zoom);
      guest.sendInputEvent({ type: 'mouseMove', x, y });
      guest.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 });
      guest.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 });
    }, target);
    await expect(taskTabs).toHaveCount(4 + i);
    await expect(window.locator('body')).toHaveClass(/agent-first-mode/);
    await expect.poll(() => currentUrl(window)).toBe(`${PRODUCT_ORIGIN}/dashboard/popup`);
  }
  // Same-chat custody is enough for display, but not model authority: the
  // service's scoped controller still owns only the original three pages.
  expect(await window.evaluate(async () => (await window.electronAPI.getAgentState()).state.taskTabs.length)).toBe(3);
  const strip = window.locator('#agent-task-page-list');
  await expect.poll(() => strip.evaluate(el => el.scrollWidth > el.clientWidth + 1)).toBe(true);
  for (const theme of ['dark', 'light']) {
    await window.evaluate(theme => document.documentElement.dataset.theme = theme, theme);
    await strip.evaluate(el => { el.scrollLeft = 0; });
    await expect(strip).toHaveClass(/overflow-end/);
    expect(await strip.evaluate(el => getComputedStyle(el).maskImage)).not.toBe('none');
    await window.screenshot({ animations: 'disabled', path: testInfo.outputPath(`full-view-tabs-${theme}.png`) });
  }
  await strip.evaluate(el => { el.scrollLeft = el.scrollWidth; });
  await expect(strip).toHaveClass(/overflow-start/);
  for (let remaining = 5; remaining >= 0; remaining -= 1) {
    await window.locator('#agent-task-page-list .tab.active .tab-close').click();
    await expect(taskTabs).toHaveCount(remaining);
    await expect(window.locator('body')).toHaveClass(/agent-first-mode/);
    if (remaining) await expect(window.locator('#agent-task-page-list .tab.active')).toBeVisible();
  }
  await expect(window.locator('body')).toHaveClass(/agent-workspace-page-empty/);
  await expect(window.locator('#agent-task-page-count')).toHaveText('0');
  await window.locator('#agent-first-reduce').click();
  await expect(window.locator('body')).not.toHaveClass(/agent-first-mode/);
  await expect(window.locator(`.tab.active[data-tab-id="${foreignId}"]`)).toBeVisible();
});

test('baseline: file delivery uses scoped download authority and a verified receipt', async ({
  window,
  harness,
  electronApp,
}) => {
  await harness.setContentFixture(URLS.fileTarget, {
    body: 'Freedom quarterly report fixture',
    contentType: 'text/plain; charset=utf-8',
  });
  await prepareTask(
    window,
    harness,
    URLS.fileDownload,
    `<!doctype html><title>Quarterly report</title><main>
      <h1>Quarterly report</h1>
      <a id="download" href="${URLS.fileTarget}" download="freedom-quarterly-report.txt">
        Download quarterly report
      </a>
      <p id="status">No artifact delivered</p>
    </main>`
  );

  await window
    .locator('#agent-prompt')
    .fill(
      'PRODUCT_FILE_DOWNLOAD: download the quarterly report and provide a verified artifact receipt.'
    );
  await window.locator('#agent-run').click();
  await expect(window.locator('#agent-approval')).toBeVisible({ timeout: 10_000 });
  await expect(window.locator('#agent-approval-action')).toHaveText('Download quarterly report?');
  await expect(window.locator('#agent-approval-origin')).toHaveText('agent-product.test');
  // First-send FLIP briefly keeps the launcher's wide composer geometry.
  // Assert the settled approval layout, including equal choices and the footer.
  await expect.poll(() => window.locator('#agent-approval').evaluate((approval) => {
    const decline = approval.querySelector('#agent-approval-decline').getBoundingClientRect();
    const allow = approval.querySelector('#agent-approval-approve').getBoundingClientRect();
    const status = approval.querySelector('.agent-approval-status').getBoundingClientRect();
    return {
      sameRow: Math.abs(decline.top - allow.top) <= 1,
      equalWidth: Math.abs(decline.width - allow.width) <= 1,
      statusBelow: status.top > Math.max(decline.bottom, allow.bottom),
    };
  })).toEqual({ sameRow: true, equalWidth: true, statusBelow: true });
  await window.locator('#agent-approval-approve').click();
  const shelfCard = window.locator('#download-shelf .download-card');
  await expect(shelfCard).toBeVisible({ timeout: 10_000 });
  const shelfLayout = await shelfCard.evaluate((card) => {
    const cardRect = card.getBoundingClientRect();
    const sidebarRect = document.querySelector('#agent-sidebar .agent-sidebar-inner').getBoundingClientRect();
    return {
      cardRight: cardRect.right,
      viewportRight: window.innerWidth,
      sidebarLeft: sidebarRect.left,
    };
  });
  expect(shelfLayout.cardRight).toBeLessThanOrEqual(shelfLayout.viewportRight);
  expect(shelfLayout.cardRight).toBeLessThan(shelfLayout.sidebarLeft);
  await expect(window.locator('#agent-run-status')).toHaveText('Complete', { timeout: 15_000 });
  const downloadsDir = await electronApp.evaluate(({ app }) => app.getPath('downloads'));
  const downloadedContent = fs.readFileSync(
    path.join(downloadsDir, 'freedom-quarterly-report.txt'),
    'utf8'
  );
  const result = await recordQualification(window, 'file-download-receipt', CLASSIFICATION.PASS, {
    artifact: observedDownloadArtifact,
    downloadedContent,
  });

  expect(result.assistantOutput).toContain("Freedom's Downloads folder");
  expect(result.assistantOutput).toContain('verified that the artifact is available');
  expect(result.advertisedTools).toEqual([...EXPECTED_TOOL_NAMES].sort());
  expect(result.downloadedContent).toBe('Freedom quarterly report fixture');
  expect(result.artifact).toMatchObject({
    artifactId: expect.stringMatching(/^artifact_[a-f0-9]{20}$/),
    filename: 'freedom-quarterly-report.txt',
    state: 'completed',
    location: 'downloads',
    available: true,
  });
  expect(result.artifact).not.toHaveProperty('savePath');
  expect(JSON.stringify(result.artifact)).not.toContain('/Users/');
  await expect(window.locator('.agent-artifact')).toContainText('freedom-quarterly-report.txt');
  await expect(window.locator('.agent-turn-outcome').last()).toBeHidden();
  expect(operations).toEqual(['browser_snapshot', 'browser_download', 'browser_list_downloads']);
});

test('baseline: file upload uses native user selection and a redacted receipt', async ({
  window,
  harness,
  electronApp,
}) => {
  const userDataDir = await electronApp.evaluate(({ app }) => app.getPath('userData'));
  const selectedPath = path.join(userDataDir, 'private-agent-upload.txt');
  fs.writeFileSync(selectedPath, 'Freedom upload fixture', 'utf8');
  await electronApp.evaluate(({ dialog }, filePath) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [filePath] });
  }, selectedPath);
  await prepareTask(
    window,
    harness,
    URLS.fileUpload,
    `<!doctype html><title>Application upload</title><main>
      <h1>Application upload</h1>
      <label for="resume">Résumé file</label>
      <input id="resume" type="file" aria-label="Résumé file" accept=".txt">
      <p id="status">No file selected</p>
      <script>
        document.querySelector('#resume').addEventListener('change', (event) => {
          const file = event.target.files[0];
          document.querySelector('#status').textContent = file
            ? 'Selected file: ' + file.name + ' (' + file.size + ' bytes)'
            : 'No file selected';
        });
      </script>
    </main>`
  );

  await window
    .locator('#agent-prompt')
    .fill('PRODUCT_FILE_UPLOAD: attach the résumé file I choose and verify the page received it.');
  await window.locator('#agent-run').click();
  await expect(window.locator('#agent-approval')).toBeVisible({ timeout: 10_000 });
  await expect(window.locator('#agent-approval-action')).toHaveText(
    'Choose a file to share with agent-product.test?'
  );
  await expect(window.locator('#agent-approval-origin')).toContainText('Résumé file');
  await expect(window.locator('#agent-approval-origin')).toContainText('never shows Agent');
  await expect(window.locator('#agent-approval-approve')).toHaveText('Choose file…');
  await window.locator('#agent-approval-approve').click();

  await expect(window.locator('#agent-run-status')).toHaveText('Complete', { timeout: 15_000 });
  const result = await recordQualification(window, 'file-upload-receipt', CLASSIFICATION.PASS, {
    upload: observedUploadReceipt,
    selectedStatus: await guestValue(window, 'document.querySelector("#status").textContent'),
  });

  expect(result.assistantOutput).toContain('private-agent-upload.txt');
  expect(result.selectedStatus).toBe('Selected file: private-agent-upload.txt (22 bytes)');
  expect(result.upload).toMatchObject({
    filename: 'private-agent-upload.txt',
    bytes: 22,
    state: 'attached',
  });
  expect(result.upload).not.toHaveProperty('path');
  expect(JSON.stringify(result.upload)).not.toContain(userDataDir);
  expect(operations).toEqual(['browser_snapshot', 'browser_upload', 'browser_snapshot']);
});

test('privileged capability: wallet connect and signatures use Agent-native approval', async ({
  window,
  harness,
}) => {
  await createUnlockedTestWallet(window);
  await prepareTask(window, harness, URLS.wallet, walletFixtureBody());

  await window
    .locator('#agent-prompt')
    .fill(
      'PRODUCT_AGENT_WALLET_APPROVE: connect the wallet, sign the exact personal message, and sign the exact typed data. Ask me for every wallet decision.'
    );
  await window.locator('#agent-run').click();

  await expect(window.locator('#agent-approval')).toBeVisible({ timeout: 10_000 });
  await expect(window.locator('#agent-approval-action')).toHaveText(
    'Connect this site to a wallet account?'
  );
  await expect(window.locator('#agent-wallet-approval-summary')).toContainText(
    'agent-product.test'
  );
  await expect(window.locator('#agent-wallet-account option')).toHaveCount(1);
  await expect(window.locator('#agent-approval-approve')).toHaveText('Connect once');
  await window.locator('#agent-approval-approve').click();

  // Each signature card is approved by the exact request it shows, never by
  // its place in the sequence (#1102).
  const summary = window.locator('#agent-wallet-approval-summary');
  await expect(summary).toContainText('Freedom Agent exact personal message', {
    timeout: 10_000,
  });
  await expect(summary).toContainText('Personal message');
  await expect(window.locator('#agent-approval-action')).toHaveText(
    'Approve this wallet signature?'
  );
  await expect(window.locator('#agent-approval-approve')).toHaveText('Sign once');
  await window.locator('#agent-approval-approve').click();

  await expect(summary).toContainText('Approve typed Freedom action', { timeout: 10_000 });
  await expect(summary).toContainText('EIP-712 typed data');
  await expect(summary).toContainText('Freedom Agent Fixture');
  await expect(window.locator('#agent-approval-approve')).toHaveText('Sign once');
  await window.locator('#agent-approval-approve').click();

  await expect(window.locator('#agent-run-status')).toHaveText('Complete', { timeout: 15_000 });
  const connectionStatus = await guestValue(
    window,
    'document.querySelector("#connection-status").textContent'
  );
  const personalStatus = await guestValue(
    window,
    'document.querySelector("#personal-status").textContent'
  );
  const typedStatus = await guestValue(
    window,
    'document.querySelector("#typed-status").textContent'
  );
  const result = await recordQualification(
    window,
    'agent-native-wallet-signatures',
    CLASSIFICATION.PASS,
    { connectionStatus, personalStatus, typedStatus, walletReceipts: observedWalletReceipts }
  );

  expect(result.connectionStatus).toMatch(/^Connected 0x[0-9a-fA-F]{40}$/);
  expect(result.personalStatus).toMatch(/^Personal signature 0x[0-9a-fA-F]{8}$/);
  expect(result.typedStatus).toMatch(/^Typed signature 0x[0-9a-fA-F]{8}$/);
  expect(result.walletReceipts).toEqual([
    expect.objectContaining({ action: 'connected', origin: 'https://agent-product.test' }),
    expect.objectContaining({ action: 'signed', signatureType: 'personal_sign' }),
    expect.objectContaining({ action: 'signed', signatureType: 'eth_signTypedData_v4' }),
  ]);
  expect(JSON.stringify(result.walletReceipts)).not.toMatch(/0x[0-9a-fA-F]{130}/);
  expect(result.assistantOutput).toContain('safe wallet receipts');
  expect(operations).toEqual([
    'browser_snapshot',
    'browser_click',
    'browser_snapshot',
    'browser_click',
    'browser_wait',
    'browser_snapshot',
    'browser_click',
    'browser_wait',
    'browser_snapshot',
    'browser_click',
    'browser_wait',
    'browser_snapshot',
  ]);
});

test('privileged capability: declining an Agent wallet request is final and recoverable', async ({
  window,
  harness,
}) => {
  await createUnlockedTestWallet(window);
  await prepareTask(window, harness, URLS.walletDecline, walletFixtureBody(), 'every');

  await window
    .locator('#agent-prompt')
    .fill('PRODUCT_AGENT_WALLET_DECLINE: try to connect the wallet once.');
  await window.locator('#agent-run').click();

  await expect(window.locator('#agent-approval-action')).toHaveText(
    'Let Agent click “Connect wallet”?',
    { timeout: 10_000 }
  );
  await window.locator('#agent-approval-approve').click();
  await expect(window.locator('#agent-approval-action')).toHaveText(
    'Let Agent click “Freedom wallet”?',
    { timeout: 10_000 }
  );
  await window.locator('#agent-approval-approve').click();
  await expect(window.locator('#agent-approval-action')).toHaveText(
    'Connect this site to a wallet account?',
    { timeout: 10_000 }
  );
  await window.locator('#agent-approval-decline').click();

  await expect(window.locator('#agent-run-status')).toHaveText('Complete', { timeout: 15_000 });
  await expect(window.locator('.agent-tool-item').last()).toContainText('Wallet request declined');
  // The page hears of the decline asynchronously, so poll rather than read once.
  await expect
    .poll(() => guestValue(window, 'document.querySelector("#connection-status").textContent'))
    .toBe('Connection rejected 4001');
  expect((await window.locator('#agent-output').textContent()) || '').toContain(
    'left it disconnected'
  );
  expect(operations).toEqual([
    'browser_snapshot',
    'browser_click',
    'browser_snapshot',
    'browser_click',
  ]);
});

test('privileged capability: locked-wallet transaction shows exact data and returns a safe receipt', async ({
  electronApp,
  window,
  harness,
}) => {
  await serveAgentSendChain(electronApp);
  await createUnlockedTestWallet(window);
  await lockTestWallet(window);
  await prepareTask(window, harness, URLS.walletTransaction, walletFixtureBody());

  await window
    .locator('#agent-prompt')
    .fill(
      'PRODUCT_AGENT_WALLET_TRANSACTION: connect the wallet and send the requested test transaction. Ask me for every wallet decision.'
    );
  await window.locator('#agent-run').click();

  await expect(window.locator('#agent-approval-action')).toHaveText(
    'Connect this site to a wallet account?',
    { timeout: 10_000 }
  );
  await window.locator('#agent-approval-approve').click();

  await expect(window.locator('#agent-approval-action')).toHaveText(
    'Approve this wallet transaction?',
    { timeout: 10_000 }
  );
  const summary = window.locator('#agent-wallet-approval-summary');
  await expect(summary).toContainText('0x3333333333333333333333333333333333333333');
  await expect(summary).toContainText('1.0 xDAI');
  // The core's view: its gas limit times its fee cap.
  await expect(summary).toContainText('Maximum fee0.0000273 xDAI');
  await expect(summary).toContainText('0xabcdef12');
  await expect(window.locator('#agent-approval-approve')).toHaveText('Confirm transaction');
  await window.locator('#agent-approval-approve').click();

  await expect(window.locator('#agent-wallet-unlock')).toBeVisible();
  await expect(window.locator('#agent-approval-message')).toHaveText('Wallet is locked');
  await window.locator('#agent-wallet-password').fill(WALLET_PASSWORD);
  await window.locator('#agent-wallet-unlock-submit').click();

  await expect(window.locator('#agent-run-status')).toHaveText('Complete', { timeout: 15_000 });
  const deterministicHash = `0x${'ab'.repeat(32)}`;
  const transactionStatus = await guestValue(
    window,
    'document.querySelector("#transaction-status").textContent'
  );
  const identityStatus = await window.evaluate(() => window.identity.getStatus());
  const agentSends = await electronApp.evaluate(() => globalThis.__agentSends.slice());
  expect(agentSends).toHaveLength(1);
  const result = await recordQualification(
    window,
    'agent-native-wallet-transaction',
    CLASSIFICATION.PASS,
    {
      transactionStatus,
      identityUnlocked: identityStatus?.isUnlocked,
      capturedTransaction: agentSends[0],
      walletReceipts: observedWalletReceipts,
    }
  );

  expect(result.transactionStatus).toBe(`Transaction ${deterministicHash}`);
  expect(result.identityUnlocked).toBe(true);
  expect(result.capturedTransaction).toEqual({
    // The transaction the core prepared and the sheet approved, in main's
    // form (page-core-sends): the page's 0xde0b6b3a7640000 (1 xDAI), the
    // core's gas limit (its estimate plus 20%) and its gas price (the
    // quote's 1 gwei, plus its 30% headroom).
    transaction: {
      to: '0x3333333333333333333333333333333333333333',
      value: '1000000000000000000',
      data: '0xabcdef12',
      gasLimit: '21000',
      chainId: 100,
      gasPrice: '1300000000',
    },
    context: { kind: 'dapp-send', origin: PRODUCT_ORIGIN },
  });
  expect(result.walletReceipts).toEqual([
    expect.objectContaining({ action: 'connected', origin: PRODUCT_ORIGIN }),
    expect.objectContaining({
      action: 'broadcast',
      transactionHash: deterministicHash,
      paymentId: 'payment_agent_wallet_test',
    }),
  ]);
  expect(JSON.stringify(result.walletReceipts)).not.toContain('abcdef12');
  expect(result.assistantOutput).toContain('safe transaction receipt');
  expect(operations).toEqual([
    'browser_snapshot',
    'browser_click',
    'browser_snapshot',
    'browser_click',
    'browser_wait',
    'browser_snapshot',
    'browser_click',
    'browser_wait',
    'browser_snapshot',
  ]);
});

test('privileged capability: direct wallet transfer needs exact approval and no dApp', async ({
  window,
  harness,
}) => {
  await createUnlockedTestWallet(window);
  await lockTestWallet(window);
  await prepareTask(
    window,
    harness,
    URLS.walletTransaction,
    '<!doctype html><title>Freedom home</title><main><h1>Freedom</h1></main>'
  );

  await window
    .locator('#agent-prompt')
    .fill('PRODUCT_DIRECT_WALLET_TRANSFER: send 0.01 GNO on Gnosis to the specified recipient.');
  await window.locator('#agent-run').click();

  await expect(window.locator('#agent-approval-action')).toHaveText(
    'Send these funds from your Freedom wallet?',
    { timeout: 10_000 }
  );
  await expect(window.locator('#agent-approval-origin')).toContainText(
    'Prepared directly by Freedom'
  );
  const summary = window.locator('#agent-wallet-approval-summary');
  await expect(summary).toContainText('Gnosis');
  await expect(summary).toContainText('0x3333333333333333333333333333333333333333');
  await expect(summary).toContainText('0.01 GNO');
  await expect(summary).toContainText('0.000021 xDAI');
  await expect(summary).toContainText('0x9C58BAcC331c9aa871AFD802DB6379a98e80CEdb');
  await expect(summary).not.toContainText('Site');
  await expect(window.locator('#agent-approval-approve')).toHaveText('Send once');
  await window.locator('#agent-approval-approve').click();

  await expect(window.locator('#agent-wallet-unlock')).toBeVisible();
  await window.locator('#agent-wallet-password').fill(WALLET_PASSWORD);
  await window.locator('#agent-wallet-unlock-submit').click();
  await expect(window.locator('#agent-run-status')).toHaveText('Complete', { timeout: 15_000 });

  const deterministicHash = `0x${'ab'.repeat(32)}`;
  const harnessState = await harness.state();
  const result = await recordQualification(
    window,
    'agent-direct-wallet-transfer',
    CLASSIFICATION.PASS,
    {
      capturedTransaction: harnessState.agentWalletTransaction,
      walletReceipt: observedDirectWalletReceipt,
    }
  );

  expect(result.capturedTransaction).toEqual({
    transaction: {
      to: '0x9C58BAcC331c9aa871AFD802DB6379a98e80CEdb',
      value: '0',
      data: expect.stringMatching(/^0xa9059cbb/),
      gasLimit: '21000',
      chainId: 100,
      gasPrice: '1000000000',
    },
    context: {
      kind: 'wallet-send',
      origin: 'freedom-agent',
      asset: '0x9C58BAcC331c9aa871AFD802DB6379a98e80CEdb',
      amount: '10000000000000000',
      toAddress: '0x3333333333333333333333333333333333333333',
      metadata: { source: 'agent', assetSymbol: 'GNO' },
    },
  });
  expect(result.walletReceipt).toEqual({
    action: 'broadcast',
    chainId: 100,
    transactionHash: deterministicHash,
    paymentId: 'payment_agent_wallet_test',
    recipient: '0x3333333333333333333333333333333333333333',
    amount: '0.01',
    asset: 'GNO',
  });
  expect(JSON.stringify(result.walletReceipt)).not.toMatch(/private|signature|rawTransaction/);
  expect(result.assistantOutput).toContain(deterministicHash);
  await expect(window.locator('.agent-turn-outcome').last()).toContainText(
    'Wallet transfer broadcast'
  );
  expect(operations).toEqual(['wallet_transfer']);
});

test('node intelligence: reports redacted integrated-service status without a browser tab', async ({
  window,
}) => {
  await configureFixtureProvider(window);

  await runTask(window, 'PRODUCT_NODE_STATUS: check the health of all Freedom nodes.');

  const result = await recordQualification(window, 'agent-node-status', CLASSIFICATION.PASS, {
    nodeStatus: observedNodeStatus,
  });
  expect(result.advertisedTools).toEqual([...EXPECTED_TOOL_NAMES].sort());
  expect(result.nodeStatus).toMatchObject({
    summary: {
      total: 6,
      ready: expect.any(Number),
      active: expect.any(Number),
      disabled: expect.any(Number),
      attention: expect.any(Number),
    },
    nodes: expect.arrayContaining([
      expect.objectContaining({ id: 'ant', name: 'Swarm', implementation: 'Ant' }),
      expect.objectContaining({ id: 'ipfs', name: 'IPFS', implementation: 'Freedom IPFS' }),
      expect.objectContaining({ id: 'radicle', name: 'Radicle' }),
      expect.objectContaining({ id: 'tor', name: 'Tor' }),
      expect.objectContaining({ id: 'myotis-ethereum', chainId: 1 }),
      expect.objectContaining({ id: 'myotis-gnosis', chainId: 100 }),
    ]),
  });
  expect(result.nodeStatus.nodes).toHaveLength(6);
  // Inspect fields, not prose: safe recovery text can contain "supported".
  const publicNodeFields = new Set(['id', 'name', 'implementation', 'protocols', 'chainId',
    'state', 'mode', 'running', 'ready', 'recovery']);
  for (const node of result.nodeStatus.nodes) {
    expect(Object.keys(node).filter(key => !publicNodeFields.has(key))).toEqual([]);
  }
  expect(result.assistantOutput).toContain('Checked 6 Freedom services');
  await expect(window.locator('.agent-turn-outcome').last()).toBeHidden();
  expect(operations).toEqual(['node_status']);
});

test('native skills: Pi progressively loads only the bundled Swarm postage procedure', async ({
  window,
}) => {
  await configureFixtureProvider(window);

  await runTask(
    window,
    'PRODUCT_SWARM_POSTAGE_SKILL: load the relevant procedure before planning a stamp purchase.'
  );

  const result = await recordQualification(
    window,
    'agent-native-swarm-postage-skill',
    CLASSIFICATION.PASS,
    { skillLoaded: observedSkillRead.includes('# Swarm postage batches') }
  );
  expect(result.advertisedTools).toEqual([...EXPECTED_TOOL_NAMES].sort());
  expect(result.skillLoaded).toBe(true);
  // Purchases and their recovery go through swarm_storage, approved in the panel.
  expect(observedSkillRead).toContain('swarm_storage');
  expect(observedSkillRead).toContain('action: "status"');
  expect(observedSkillRead).toContain('10^16');
  expect(result.assistantOutput).toContain('Loaded the bundled Swarm postage procedure');
  await expect(window.locator('.agent-turn-outcome').last()).toBeHidden();
  expect(operations).toEqual(['read']);
});

test('node request classifier: confidently reads the registry-selected Ant API without approval', async ({
  window,
}) => {
  await configureFixtureProvider(window);

  await runTask(window, 'PRODUCT_NODE_REQUEST_READ: inspect the Ant health API.');

  const result = await recordQualification(window, 'agent-node-request-read', CLASSIFICATION.PASS, {
    nodeRequest: observedNodeRequest,
  });
  expect(result.nodeRequest).toMatchObject({
    service: 'ant',
    transport: 'http',
    effect: 'read',
    request: { method: 'GET', path: '/health' },
    response: {
      status: 200,
      body: '{"status":"ok","version":"test-ant"}',
      bytes: expect.any(Number),
    },
  });
  await expect(window.locator('.agent-turn-outcome').last()).toBeHidden();
  expect(operations).toEqual(['node_request']);
});

test('node request: a postage purchase is refused before any approval and never reaches the node', async ({
  window,
}) => {
  await configureFixtureProvider(window);

  await window
    .locator('#agent-prompt')
    .fill('PRODUCT_NODE_REQUEST_CHANGE: create the deterministic Ant postage batch.');
  await window.locator('#agent-run').click();
  await expect(window.locator('#agent-run-status')).toHaveText('Complete', { timeout: 15_000 });
  // No Agent sheet: an Agent sheet's approval cannot buy storage. The node's
  // wallet pays only for what the user approves in the approvals panel.
  await expect(window.locator('#agent-approval-action')).toBeHidden();

  const result = await recordQualification(
    window,
    'agent-node-request-change',
    CLASSIFICATION.PASS,
    { nodeRequest: observedNodeRequest, refusal: observedNodeRequestRefusal }
  );
  expect(result.nodeRequest).toBeNull();
  expect(result.refusal).toContain("spend from the node's wallet");
  expect(result.refusal).toContain('swarm_storage');
  expect(result.assistantOutput).toContain('Freedom refused the node request');
  expect(operations).toEqual(['node_request']);
});

test('node request lifecycle: a slow write stays alive and is collected by operation ID', async ({
  window,
}) => {
  await configureFixtureProvider(window);

  await window
    .locator('#agent-prompt')
    .fill('PRODUCT_NODE_REQUEST_SLOW: run the deterministic delayed Ant change.');
  await window.locator('#agent-run').click();
  await expect(window.locator('#agent-approval-action')).toHaveText(
    'Allow this Ant node request?'
  );
  await window.locator('#agent-approval-approve').click();
  await expect(window.locator('#agent-run-status')).toHaveText('Complete', { timeout: 15_000 });

  const result = await recordQualification(
    window,
    'agent-node-request-slow-lifecycle',
    CLASSIFICATION.PASS,
    { nodeRequest: observedNodeRequest }
  );
  expect(result.nodeRequest).toMatchObject({
    service: 'ant',
    effect: 'persistent_change',
    request: { method: 'POST', path: '/test/slow-write' },
    operation: {
      state: 'responded',
      retrySafety: 'unsafe',
      operationId: expect.stringMatching(/^node_op_[a-f0-9]{24}$/),
    },
    response: { status: 202, body: '{"operation":"settled"}' },
  });
  expect(result.assistantOutput).toContain('Ant returned HTTP 202');
  expect(operations).toEqual(['node_request', 'node_operation_status']);
});

test('node lifecycle: exact approval is followed by verified manager state', async ({ window }) => {
  await configureFixtureProvider(window);

  await window
    .locator('#agent-prompt')
    .fill('PRODUCT_NODE_LIFECYCLE: restart the integrated IPFS node.');
  await window.locator('#agent-run').click();
  await expect(window.locator('#agent-approval-action')).toHaveText('Restart the IPFS node?');
  await expect(window.locator('#agent-node-request-summary')).toContainText('restart ipfs');
  await expect(window.locator('#agent-node-request-summary')).toContainText('Current state');
  await expect(window.locator('#agent-node-request-summary')).toContainText(
    'Reversible admin change'
  );
  await window.locator('#agent-approval-approve').click();
  await expect(window.locator('#agent-run-status')).toHaveText('Complete', { timeout: 15_000 });

  const result = await recordQualification(window, 'agent-node-lifecycle', CLASSIFICATION.PASS, {
    nodeLifecycle: observedNodeLifecycle,
  });
  expect(result.nodeLifecycle).toMatchObject({
    service: 'ipfs',
    action: 'restart',
    beforeState: 'running',
    afterState: 'running',
    verified: true,
  });
  expect(result.assistantOutput).toContain('Restarted IPFS and verified its state as running');
  await expect(window.locator('.agent-turn-outcome').last()).toBeHidden();
  expect(operations).toEqual(['node_lifecycle']);
});

test('node diagnostics: one honest disclosure grants bounded raw node and app evidence to the conversation', async ({
  window,
}) => {
  await configureFixtureProvider(window);

  await window
    .locator('#agent-prompt')
    .fill('PRODUCT_RAW_DIAGNOSTICS: inspect IPFS logs, then Freedom application logs.');
  await window.locator('#agent-run').click();
  await expect(window.locator('#agent-approval-action')).toHaveText(
    'Let Agent inspect recent ipfs node logs?'
  );
  await expect(window.locator('#agent-approval-origin')).toContainText(
    'Raw diagnostic logs will be added to this conversation with Ollama'
  );
  await expect(window.locator('#agent-approval-origin')).toContainText('local paths');
  await window.locator('#agent-approval-allow-conversation').click();
  await expect(window.locator('#agent-run-status')).toHaveText('Complete', { timeout: 15_000 });

  const result = await recordQualification(window, 'agent-raw-diagnostics', CLASSIFICATION.PASS, {
    nodeDiagnostics: observedNodeDiagnostics,
    appDiagnostics: observedAppDiagnostics,
  });
  expect(result.advertisedTools).toEqual([...EXPECTED_TOOL_NAMES].sort());
  expect(result.nodeDiagnostics).toMatchObject({
    scope: 'node',
    service: 'ipfs',
    capturedAt: expect.any(String),
    runtime: expect.objectContaining({ platform: expect.any(String) }),
    logs: {
      entries: expect.any(Array),
      lineCount: expect.any(Number),
      bytes: expect.any(Number),
      truncated: expect.any(Boolean),
    },
    summary: {
      scope: 'node',
      service: 'ipfs',
      lineCount: expect.any(Number),
      bytes: expect.any(Number),
      truncated: expect.any(Boolean),
    },
  });
  expect(result.appDiagnostics).toMatchObject({
    scope: 'app',
    capturedAt: expect.any(String),
    runtime: expect.objectContaining({ platform: expect.any(String) }),
    logs: {
      entries: expect.any(Array),
      lineCount: expect.any(Number),
      bytes: expect.any(Number),
      truncated: expect.any(Boolean),
    },
    summary: {
      scope: 'app',
      lineCount: expect.any(Number),
      bytes: expect.any(Number),
      truncated: expect.any(Boolean),
    },
  });
  expect(result.nodeDiagnostics.logs.lineCount).toBeLessThanOrEqual(50);
  expect(result.appDiagnostics.logs.lineCount).toBeLessThanOrEqual(50);
  expect(result.nodeDiagnostics.logs.bytes).toBeLessThanOrEqual(8192);
  expect(result.appDiagnostics.logs.bytes).toBeLessThanOrEqual(8192);
  expect(result.assistantOutput).toContain('Inspected');
  await expect(window.locator('.agent-turn-outcome').last()).toBeHidden();
  expect(operations).toEqual(['node_diagnostics', 'app_diagnostics']);
});
