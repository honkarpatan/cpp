// src/aiSettingsPage.js
// Custom AI Model Profiles manager page (OpenAI, Anthropic, Custom OpenAI-compatible endpoints).
// Built-in Gemini uses server-side GEMINI_API_KEY and never shows a key input field.

const Page = acode.require('page');
const actionStack = acode.require('actionStack');
const toast = acode.require('toast');
const confirm = acode.require('confirm');

const STACK_ID = 'cpp-ai-models-page';

function el(tagName, props = {}, ...children) {
  const node = document.createElement(tagName);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = v;
    else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of children.flat()) {
    if (c == null || c === false) continue;
    node.append(c.nodeType ? c : document.createTextNode(String(c)));
  }
  return node;
}

export async function fetchAiStatus() {
  try {
    const resp = await fetch('/api/ai/status');
    if (!resp.ok) return null;
    return await resp.json();
  } catch (_) {
    return null;
  }
}

export async function fetchAiProfiles() {
  try {
    const resp = await fetch('/api/ai/profiles');
    if (!resp.ok) return [];
    const data = await resp.json();
    return Array.isArray(data.profiles) ? data.profiles : [];
  } catch (_) {
    return [];
  }
}

export function openAiModelsPage(onProfilesChanged) {
  const back = el('span', { class: 'icon arrow_back', 'data-action': 'back' });
  const page = Page('Manage Custom AI Models', { lead: back });
  const body = el('div', { class: 'cpp-tools-settings-body cpp-ai-models-body' });
  page.appendBody(body);

  const close = () => {
    try { page.hide?.(); page.parentElement?.removeChild(page); } catch (_) {}
    try { actionStack.remove(STACK_ID); } catch (_) {}
    if (typeof onProfilesChanged === 'function') onProfilesChanged();
  };
  back.onclick = close;
  try {
    if (actionStack.has && actionStack.has(STACK_ID)) actionStack.remove(STACK_ID);
    actionStack.push({ id: STACK_ID, action: close });
  } catch (_) {}

  let statusData = null;
  let profiles = [];

  const formState = {
    provider: 'openai',
    label: '',
    model: 'gpt-4o-mini',
    endpointUrl: '',
    apiKey: '',
  };

  async function reload() {
    const [st, profs] = await Promise.all([fetchAiStatus(), fetchAiProfiles()]);
    statusData = st;
    profiles = profs;
    render();
  }

  function render() {
    body.textContent = '';

    const builtinCard = el(
      'div',
      { class: 'cpp-ai-card' },
      el('div', { class: 'cpp-ai-card-title', text: 'Built-in Gemini (Server-Managed)' }),
      el('div', {
        class: 'cpp-ai-card-sub',
        text: statusData?.geminiConfigured
          ? 'Gemini server credentials active (default: gemini-4-hydrogen). No client API key required.'
          : 'Uses server-side GEMINI_API_KEY when provisioned. You can also bind your own purchased OpenAI, Anthropic, or custom HTTPS endpoint below.',
      })
    );

    const providerSelect = el(
      'select',
      {
        class: 'cpp-ai-field-input',
        onchange: (e) => {
          formState.provider = e.target.value;
          if (formState.provider === 'openai' && (!formState.model || formState.model === 'claude-3-5-sonnet-latest')) {
            formState.model = 'gpt-4o-mini';
          } else if (formState.provider === 'anthropic') {
            formState.model = 'claude-3-5-sonnet-latest';
          }
          render();
        },
      },
      el('option', { value: 'openai', selected: formState.provider === 'openai', text: 'OpenAI (api.openai.com)' }),
      el('option', { value: 'anthropic', selected: formState.provider === 'anthropic', text: 'Anthropic Claude' }),
      el('option', { value: 'custom', selected: formState.provider === 'custom', text: 'Custom OpenAI-Compatible Endpoint (HTTPS)' })
    );

    const labelInput = el('input', {
      type: 'text',
      class: 'cpp-ai-field-input',
      placeholder: 'e.g. My GPT-4o / DeepSeek / OpenRouter',
      value: formState.label,
      oninput: (e) => { formState.label = e.target.value; },
    });

    const modelInput = el('input', {
      type: 'text',
      class: 'cpp-ai-field-input',
      placeholder: formState.provider === 'anthropic' ? 'claude-3-5-sonnet-latest' : 'gpt-4o-mini',
      value: formState.model,
      oninput: (e) => { formState.model = e.target.value; },
    });

    const endpointInput = el('input', {
      type: 'url',
      class: 'cpp-ai-field-input',
      placeholder:
        formState.provider === 'openai'
          ? 'Optional (defaults to https://api.openai.com/v1/chat/completions)'
          : formState.provider === 'anthropic'
            ? 'Optional (defaults to https://api.anthropic.com/v1/messages)'
            : 'https://openrouter.ai/api/v1/chat/completions',
      value: formState.endpointUrl,
      oninput: (e) => { formState.endpointUrl = e.target.value; },
    });

    const keyInput = el('input', {
      type: 'password',
      class: 'cpp-ai-field-input',
      placeholder: 'Paste your purchased model API key (stored server-side)',
      autocomplete: 'off',
      value: formState.apiKey,
      oninput: (e) => { formState.apiKey = e.target.value; },
    });

    const saveBtn = el('button', {
      type: 'button',
      class: 'cpp-ai-btn is-primary',
      text: 'Save Model Profile',
      onclick: async () => {
        try {
          const resp = await fetch('/api/ai/profiles', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              provider: formState.provider,
              label: formState.label.trim(),
              model: formState.model.trim(),
              endpointUrl: formState.endpointUrl.trim(),
              apiKey: formState.apiKey.trim(),
            }),
          });
          const data = await resp.json();
          if (!resp.ok || !data.ok) {
            toast(data.error || 'Could not save profile', 2600);
            return;
          }
          formState.label = '';
          formState.apiKey = '';
          formState.endpointUrl = '';
          toast('AI model profile saved', 1800);
          await reload();
        } catch (err) {
          toast('Failed: ' + (err.message || err), 2600);
        }
      },
    });

    const addForm = el(
      'div',
      { class: 'cpp-ai-card' },
      el('div', { class: 'cpp-ai-card-title', text: 'Bind Custom Purchased AI Model' }),
      el('label', { class: 'cpp-ai-field' }, el('span', { text: 'Provider' }), providerSelect),
      el('label', { class: 'cpp-ai-field' }, el('span', { text: 'Display Name' }), labelInput),
      el('label', { class: 'cpp-ai-field' }, el('span', { text: 'Model ID' }), modelInput),
      el('label', { class: 'cpp-ai-field' }, el('span', { text: 'HTTPS Endpoint URL' }), endpointInput),
      el('label', { class: 'cpp-ai-field' }, el('span', { text: 'API Key (masked after save)' }), keyInput),
      el('div', { class: 'cpp-ai-form-actions' }, saveBtn)
    );

    const listCard = el(
      'div',
      { class: 'cpp-ai-card' },
      el('div', { class: 'cpp-ai-card-title', text: `Saved Custom Profiles (${profiles.length})` }),
      profiles.length === 0
        ? el('div', { class: 'cpp-ai-card-sub', text: 'No custom profiles saved yet.' })
        : el(
            'div',
            { class: 'cpp-ai-prof-list' },
            profiles.map((p) =>
              el(
                'div',
                { class: 'cpp-ai-prof-row' },
                el(
                  'div',
                  { class: 'cpp-ai-prof-info' },
                  el('div', { class: 'cpp-ai-prof-name', text: `${p.label} (${p.provider})` }),
                  el('div', {
                    class: 'cpp-ai-prof-meta',
                    text: `${p.model}${p.endpointUrl ? ' · ' + p.endpointUrl : ''}${p.maskedKey ? ' · Key ' + p.maskedKey : ''}`,
                  })
                ),
                el('button', {
                  type: 'button',
                  class: 'cpp-ai-btn is-danger',
                  text: 'Delete',
                  onclick: async () => {
                    const ok = await confirm('Remove model profile?', `Delete "${p.label}"?`);
                    if (!ok) return;
                    await fetch('/api/ai/profiles/' + encodeURIComponent(p.id), { method: 'DELETE' });
                    toast('Profile removed', 1500);
                    await reload();
                  },
                })
              )
            )
          )
    );

    body.append(el('section', { class: 'settings-section cpp-ai-settings-wrap' }, builtinCard, listCard, addForm));
  }

  if (typeof app !== 'undefined' && app.append) app.append(page);
  else document.body.appendChild(page);
  reload();
}
