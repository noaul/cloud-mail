(() => {
  const state = new URLSearchParams(location.search).get('state');
  const btn = document.querySelector('#approve');
  const notice = document.querySelector('#notice');
  if (top !== self || location.origin !== 'https://mail.uov.me' || !/^[a-f0-9]{64}$/.test(state || '')) {
    notice.textContent = '请从管理台重新发起登录。';
    return;
  }
  btn.disabled = false;
  btn.onclick = async () => {
    btn.disabled = true;
    try {
      const token = localStorage.getItem('token');
      if (!token) throw Error();
      const response = await fetch('/api/my/mcp-ticket', {method:'POST', redirect:'error',
        headers:{'Content-Type':'application/json',Authorization:token},body:JSON.stringify({state})});
      const {code,data} = await response.json();
      if (code !== 200 || !data?.ticket) throw Error();
      document.querySelector('[name=ticket]').value = data.ticket;
      document.forms[0].submit();
    } catch {
      notice.textContent = '请在“切换账号”中先登录 Cloud Mail 主账号，然后回到本页重试。';
      btn.disabled = false;
    }
  };
})();