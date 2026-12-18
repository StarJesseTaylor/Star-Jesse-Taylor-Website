(() => {
  'use strict';
  // Respect the height of the sticky navigation and workshop announcement.
  for (const anchor of document.querySelectorAll('.cp-coach-cta a[href="#packages"], a[href="#group-plans"]')) {
    anchor.addEventListener('click', event => {
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const target = document.getElementById(anchor.hash.slice(1));
      if (!target) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      target.tabIndex = -1;
      target.focus({preventScroll:true});
      target.scrollIntoView({block:'start'});
    }, true);
  }
  const section = document.querySelector('[data-coaching-prices]');
  if (section) {
    const buttons = [...section.querySelectorAll('button[data-filter]')];
    const plans = [...section.querySelectorAll('[data-plan]')];
    const limit = section.querySelector('[data-limit]');
    const result = section.querySelector('[data-result]');
    const reset = section.querySelector('[data-reset]');
    let filter = 'all';
    function update() {
      let count = 0;
      for (const b of buttons) b.setAttribute('aria-pressed', String(b.dataset.filter === filter));
      for (const p of plans) {
        const fits = filter === 'all' || p.dataset.types.split(' ').includes(filter);
        p.hidden = !(fits && (!limit.value || Number(p.dataset.cost) <= Number(limit.value)));
        if (!p.hidden) count++;
      }
      for (const group of section.querySelectorAll('[data-set]')) {
        const n = group.querySelectorAll('[data-plan]:not([hidden])').length;
        group.hidden = n === 0;
        group.classList.toggle('cp-single', n === 1);
      }
      reset.hidden = filter === 'all' && !limit.value;
      result.textContent = count ? count + (count === 1 ? ' option' : ' options') + ' · Highest price first' :
        'No matches. Raise the limit or see all options.';
    }
    for (const b of buttons) b.addEventListener('click', () => {filter = b.dataset.filter; update();});
    limit.addEventListener('change', update);
    reset.addEventListener('click', () => {filter = 'all'; limit.value = ''; update(); buttons[0].focus();});
    section.querySelector('[data-controls]').hidden = false;
    update();
  }
  const formChoice = document.querySelector('[data-coaching-choice]');
  if (formChoice) {
    const current = new URLSearchParams(location.search).get('plan');
    const fromLink = [...formChoice.options].find(o => o.dataset.key && o.dataset.key === current);
    if (fromLink && !formChoice.value) fromLink.selected = true;
    const detail = document.querySelector('[data-choice-info]');
    function describe() {
      detail.textContent = formChoice.selectedOptions[0]?.dataset.detail || '';
      detail.hidden = !detail.textContent;
    }
    formChoice.addEventListener('change', describe);
    window.addEventListener('pageshow', describe);
    formChoice.form.addEventListener('submit', e => {
      if (!formChoice.checkValidity()) {
        e.preventDefault();
        e.stopImmediatePropagation();
        formChoice.reportValidity();
      }
    }, true);
    describe();
  }
})();
