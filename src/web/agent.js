const markdown = document.getElementById('task-markdown-copy');
if (markdown) {
  const fitMarkdown = () => {
    markdown.style.height = 'auto';
    markdown.style.height = `${markdown.scrollHeight + 4}px`;
  };
  fitMarkdown();
  window.addEventListener('resize', fitMarkdown);
}

for (const button of document.querySelectorAll('button[data-copy-target]')) {
  button.addEventListener('click', async () => {
    const target = document.getElementById(button.dataset.copyTarget);
    const status = document.getElementById('copy-status');
    try {
      await navigator.clipboard.writeText(target.value);
    } catch {
      target.focus();
      target.select();
      try {
        if (!document.execCommand('copy')) throw new Error('Copy unavailable');
      } catch {
        status.textContent = 'Clipboard unavailable. Text selected for manual copy.';
        return;
      }
    }
    status.textContent = `Copied ${target.value.length} characters to clipboard`;
  });
}
