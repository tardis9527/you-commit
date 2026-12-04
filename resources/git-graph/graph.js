(() => {
  const vscode = acquireVsCodeApi();
  const byId = (id) => document.getElementById(id);
  const [repo, branch, remote, refresh, status, history, rows, more, details] = [
    'repo',
    'branch',
    'remote',
    'refresh',
    'status',
    'history',
    'rows',
    'more',
    'details',
  ].map(byId);
  const dateFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short' });
  const refsByHash = new Map();
  const rowsByHash = new Map();
  const svgNS = 'http://www.w3.org/2000/svg';
  let head;
  let selected;
  let graphWidth = 56;

  function element(tag, text, className) {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    if (className) node.className = className;
    return node;
  }

  function svgElement(tag, attrs) {
    const node = document.createElementNS(svgNS, tag);
    for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
    return node;
  }

  function formatDate(iso) {
    const date = new Date(iso);
    return Number.isFinite(date.getTime()) ? dateFormat.format(date) : iso;
  }

  function setStatus(text) {
    status.textContent = text;
    status.hidden = !text;
  }

  function selectRow(hash) {
    const previous = rowsByHash.get(selected);
    previous?.classList.remove('selected');
    previous?.querySelector('button')?.removeAttribute('aria-current');
    selected = hash;
    const row = rowsByHash.get(hash);
    row?.classList.add('selected');
    row?.querySelector('button')?.setAttribute('aria-current', 'true');
  }

  function graphCell(row) {
    const x = (lane) => 12 + 16 * lane;
    const svg = svgElement('svg', { width: graphWidth, height: 28, 'aria-hidden': 'true' });
    for (const edge of row.edges) {
      const x1 = x(edge.from);
      const x2 = x(edge.to);
      const y1 = edge.start === 'top' ? 0 : 14;
      const y2 = edge.end === 'bottom' ? 28 : 14;
      const middle = (y1 + y2) / 2;
      const path =
        x1 === x2
          ? `M ${x1} ${y1} V ${y2}`
          : `M ${x1} ${y1} C ${x1} ${middle}, ${x2} ${middle}, ${x2} ${y2}`;
      svg.append(svgElement('path', { d: path, class: `lane-${edge.color % 8}` }));
    }
    const current = row.commit.hash === head;
    svg.append(
      svgElement('circle', {
        cx: x(row.lane),
        cy: 14,
        r: current || row.commit.parents.length > 1 ? 4.5 : 3.5,
        class: `lane-${row.color % 8}${current ? ' head-node' : ''}`,
      }),
    );
    return svg;
  }

  function makeRow(row) {
    const { commit } = row;
    const tr = element('tr');
    if (commit.parents.length > 1) tr.dataset.merge = 'true';
    const description = element('td');
    const button = element('button', undefined, 'commit-row');
    button.type = 'button';
    button.title = commit.subject;
    button.addEventListener('click', () =>
      vscode.postMessage({ type: 'select', hash: commit.hash }),
    );
    button.append(graphCell(row));
    const labels = element('span', undefined, 'labels');
    if (commit.hash === head) labels.append(element('span', 'HEAD', 'ref head'));
    for (const ref of refsByHash.get(commit.hash) ?? []) {
      const badge = element(
        'span',
        ref.kind === 'tag' ? `Tag ${ref.name}` : ref.name,
        `ref ${ref.kind}`,
      );
      badge.title = ref.name;
      labels.append(badge);
    }
    if (labels.childNodes.length) button.append(labels);
    button.append(element('span', commit.subject || '（无提交说明）', 'subject'));
    description.append(button);
    const date = element('td', formatDate(commit.date));
    date.title = commit.date;
    const author = element('td', commit.author);
    author.title = commit.author;
    const hash = element('td', commit.hash.slice(0, 8), 'hash');
    hash.title = commit.hash;
    tr.append(description, date, author, hash);
    rowsByHash.set(commit.hash, tr);
    return tr;
  }

  function detailsHeader(hash) {
    details.hidden = false;
    const close = element('button', '关闭');
    close.type = 'button';
    close.addEventListener('click', () => {
      details.hidden = true;
      selectRow(undefined);
      vscode.postMessage({ type: 'closeDetails' });
      rowsByHash.get(hash)?.querySelector('button')?.focus();
    });
    const header = element('div', undefined, 'details-header');
    header.append(element('strong', `提交 ${hash.slice(0, 8)}`), close);
    details.replaceChildren(header);
  }

  window.addEventListener('message', ({ data }) => {
    switch (data.type) {
      case 'reset':
        repo.replaceChildren(
          ...data.repositories.map((item) => {
            const option = new Option(item.name, item.id);
            option.title = item.path;
            return option;
          }),
        );
        if (data.repoId) repo.value = data.repoId;
        repo.disabled = data.repositories.length < 2;
        branch.replaceChildren(new Option('所有分支', ''));
        branch.disabled = true;
        remote.checked = data.showRemote;
        rows.replaceChildren();
        rowsByHash.clear();
        refsByHash.clear();
        selected = undefined;
        graphWidth = 56;
        details.hidden = true;
        more.hidden = true;
        history.scrollTop = 0;
        setStatus('正在读取 Git 历史…');
        break;
      case 'scope': {
        head = data.head;
        for (const ref of data.refs) {
          if (!refsByHash.has(ref.hash)) refsByHash.set(ref.hash, []);
          refsByHash.get(ref.hash).push(ref);
        }
        branch.replaceChildren(
          new Option('所有分支', ''),
          ...data.branches.map(
            (item) =>
              new Option(item.kind === 'remote' ? `${item.name}（远程）` : item.name, item.key),
          ),
        );
        if (data.focus) {
          const option = new Option(`从提交 ${data.focus.slice(0, 8)} 开始`, 'focus');
          option.disabled = true;
          branch.append(option);
        }
        branch.value = data.focus ? 'focus' : data.branch;
        branch.disabled = !data.branches.length && !data.focus;
        if (data.changedCount) {
          const cell = element('td', `◌  未提交改动（${data.changedCount} 个文件）`);
          cell.colSpan = 4;
          const row = element('tr', undefined, 'working-tree');
          row.append(cell);
          rows.append(row);
        }
        break;
      }
      case 'loadingMore':
        more.disabled = true;
        more.textContent = '加载中…';
        break;
      case 'rows': {
        const newWidth = Math.max(graphWidth, ...data.rows.map((row) => row.width * 16 + 8));
        if (newWidth > graphWidth) {
          graphWidth = newWidth;
          for (const svg of rows.querySelectorAll('svg')) svg.setAttribute('width', graphWidth);
        }
        const batch = document.createDocumentFragment();
        for (const row of data.rows) batch.append(makeRow(row));
        rows.append(batch);
        setStatus(data.empty ? '此范围内没有提交。' : '');
        more.hidden = !data.hasMore;
        more.disabled = false;
        more.textContent = '加载更多';
        break;
      }
      case 'status':
        setStatus(data.text);
        more.hidden = !data.retryMore;
        more.disabled = false;
        more.textContent = '重试加载';
        break;
      case 'reveal':
        rowsByHash.get(data.hash)?.scrollIntoView({ block: 'center' });
        break;
      case 'detailsLoading':
        selectRow(data.hash);
        detailsHeader(data.hash);
        details.append(element('p', '正在读取提交详情…'));
        break;
      case 'details': {
        const { hash, author, date, message, parent } = data.details;
        detailsHeader(hash);
        details.append(
          element('div', `${author} · ${formatDate(date)}`, 'details-meta'),
          element('code', hash),
          element('pre', message || '（无提交说明）'),
          element('strong', `变更文件（${data.files.length}）`),
        );
        if (rowsByHash.get(hash)?.dataset.merge === 'true' && parent) {
          details.append(
            element('span', `与第一父提交 ${parent.slice(0, 8)} 比较`, 'details-meta'),
          );
        }
        const files = element('ul', undefined, 'files');
        data.files.forEach((file, index) => {
          const name = file.oldPath ? `${file.oldPath} → ${file.path}` : file.path;
          const row = element('li');
          const diff = element('button', undefined, 'file');
          diff.type = 'button';
          diff.title = `打开 Diff · ${name}`;
          diff.append(element('code', file.status), element('span', name));
          diff.addEventListener('click', () => vscode.postMessage({ type: 'diff', hash, index }));
          row.append(diff);
          files.append(row);
        });
        details.append(files);
        break;
      }
      case 'detailsError':
        detailsHeader(data.hash);
        details.append(element('p', data.text));
        break;
    }
  });

  repo.addEventListener('change', () => vscode.postMessage({ type: 'repo', id: repo.value }));
  branch.addEventListener('change', () =>
    vscode.postMessage({ type: 'branch', key: branch.value }),
  );
  remote.addEventListener('change', () =>
    vscode.postMessage({ type: 'remote', visible: remote.checked }),
  );
  refresh.addEventListener('click', () => vscode.postMessage({ type: 'refresh' }));
  more.addEventListener('click', () => vscode.postMessage({ type: 'more' }));
  vscode.postMessage({ type: 'ready' });
})();
