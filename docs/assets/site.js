// Static examples only. Choosing a language never submits a prompt.
const samples = {
  en: [
    'Only inspect main.ts. Do not modify any files.',
    'I found an unused variable in main.ts. No files were changed.',
  ],
  ja: [
    'main.ts の確認だけを行ってください。ファイルは変更しないでください。',
    'main.ts に未使用の変数がありました。ファイルは変更していません。',
  ],
  ko: [
    'main.ts만 확인하고 파일은 수정하지 마세요.',
    'main.ts에서 사용하지 않는 변수를 찾았습니다. 파일은 수정하지 않았습니다.',
  ],
  de: [
    'Prüfe nur main.ts. Ändere keine Dateien.',
    'Ich habe in main.ts eine ungenutzte Variable gefunden. Keine Dateien wurden geändert.',
  ],
  fr: [
    'Examine uniquement main.ts. Ne modifie aucun fichier.',
    'J’ai trouvé une variable inutilisée dans main.ts. Aucun fichier n’a été modifié.',
  ],
  es: [
    'Revisa solo main.ts. No modifiques ningún archivo.',
    'Encontré una variable sin usar en main.ts. No se modificó ningún archivo.',
  ],
  pt: [
    'Verifique apenas main.ts. Não altere nenhum arquivo.',
    'Encontrei uma variável não utilizada em main.ts. Nenhum arquivo foi alterado.',
  ],
  ru: [
    'Проверь только main.ts. Не изменяй файлы.',
    'В main.ts есть неиспользуемая переменная. Файлы остались без изменений.',
  ],
};
const byId = (id) => document.getElementById(id);
function showExample() {
  const lang = byId('language').value;
  byId('tag').textContent = lang.toUpperCase();
  ['request', 'reply'].forEach((id, i) => {
    const [start, end] = samples[lang][i].split('main.ts');
    const code = document.createElement('code');
    code.textContent = 'main.ts';
    byId(id).lang = lang;
    byId(id).replaceChildren(start, code, end);
  });
}
byId('language').addEventListener('change', showExample);
showExample();
const commands = document.querySelectorAll('[data-cli]');
const feedback = document.querySelector('.feedback');
for (const button of commands) {
  button.addEventListener('click', () => {
    for (const choice of commands) choice.setAttribute('aria-pressed', String(choice === button));
    feedback.textContent = '';
    byId('command').textContent = 'node bin/doctor.mjs doctor ' + button.dataset.cli;
  });
}
byId('copy').addEventListener('click', async () => {
  const zh = document.documentElement.lang === 'zh-CN';
  const command = byId('command').textContent;
  try {
    await navigator.clipboard.writeText(command);
    if (command === byId('command').textContent) feedback.textContent = zh ? '已复制命令' : 'Command copied';
  } catch {
    feedback.textContent = zh ? '请选中上方命令手动复制' : 'Select the command above to copy it manually.';
  }
});
document.documentElement.classList.add('enhanced');
