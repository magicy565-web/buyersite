class BuyersiteTabs extends HTMLElement {
  connectedCallback() {
    const strip = this.querySelector<HTMLElement>('[data-tabs]');
    const tabs = Array.from(this.querySelectorAll<HTMLButtonElement>('[data-tab]'));
    const panels = Array.from(this.querySelectorAll<HTMLElement>('[data-tab-panel]'));
    if (!strip || tabs.length < 2) return;

    const select = (current: number) => {
      tabs.forEach((tab, index) => {
        const selected = index === current;
        tab.setAttribute('aria-selected', String(selected));
        tab.tabIndex = selected ? 0 : -1;
        panels[index].hidden = !selected;
      });
    };
    strip.setAttribute('role', 'tablist');
    const vertical = strip.dataset.orientation === 'vertical';
    if (vertical) strip.setAttribute('aria-orientation', 'vertical');
    strip.setAttribute('aria-label', this.getAttribute('aria-label') || 'Features');
    tabs.forEach((tab, index) => {
      tab.setAttribute('role', 'tab');
      const panel = panels[index];
      tab.setAttribute('aria-controls', panel.id);
      panel.setAttribute('role', 'tabpanel');
      panel.setAttribute('aria-labelledby', tab.id);
      panel.tabIndex = 0;
      tab.addEventListener('click', () => select(index));
      tab.addEventListener('keydown', (event) => {
        const moves: Record<string, number> = {
          ArrowLeft: (index + tabs.length - 1) % tabs.length,
          ArrowRight: (index + 1) % tabs.length,
          ...(vertical ? {
            ArrowUp: (index + tabs.length - 1) % tabs.length,
            ArrowDown: (index + 1) % tabs.length,
          } : {}),
          Home: 0,
          End: tabs.length - 1,
        };
        const next = Object.hasOwn(moves, event.key) ? moves[event.key] : undefined;
        if (next === undefined) return;
        event.preventDefault();
        select(next);
        tabs[next].focus();
      });
    });
    select(0);
    strip.hidden = false;
  }
}

class BuyersiteFilter extends HTMLElement {
  connectedCallback() {
    const controls = this.querySelector<HTMLElement>('[data-filter-controls]');
    const buttons = Array.from(this.querySelectorAll<HTMLButtonElement>('[data-filter]'));
    const cards = Array.from(this.querySelectorAll<HTMLElement>('[data-category]'));
    const status = this.querySelector<HTMLElement>('[data-filter-status]');
    if (!controls || buttons.length < 2) return;

    for (const button of buttons) {
      button.addEventListener('click', () => {
        const category = button.dataset.filter;
        for (const choice of buttons) choice.setAttribute('aria-pressed', String(choice === button));
        let count = 0;
        for (const card of cards) {
          card.hidden = Boolean(category && card.dataset.category !== category);
          if (!card.hidden) count += 1;
        }
        if (status) status.textContent = count === 1 ? '1 result' : count + ' results';
      });
    }
    controls.hidden = false;
  }
}

class BuyersiteGallery extends HTMLElement {
  connectedCallback() {
    const dialog = this.querySelector<HTMLDialogElement>('dialog');
    const photos = Array.from(this.querySelectorAll<HTMLAnchorElement>('[data-gallery-image]'));
    const display = this.querySelector<HTMLImageElement>('[data-gallery-display]');
    const caption = this.querySelector<HTMLElement>('[data-gallery-caption]');
    if (!dialog || !display || !caption || !photos.length || typeof dialog.showModal !== 'function') return;

    let selected = 0;
    let opener: HTMLAnchorElement | undefined;
    const show = (index: number) => {
      selected = (index + photos.length) % photos.length;
      const photo = photos[selected];
      display.src = photo.href;
      display.alt = photo.querySelector('img')?.alt ?? '';
      const title = photo.closest('figure')?.querySelector('figcaption')?.textContent || display.alt;
      caption.textContent = [title, photos.length > 1 ? (selected + 1) + ' / ' + photos.length : ''].filter(Boolean).join(' · ');
    };
    photos.forEach((photo, index) => {
      photo.addEventListener('click', (event) => {
        if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        opener = photo;
        show(index);
        dialog.showModal();
      });
    });
    this.querySelector('[data-gallery-close]')?.addEventListener('click', () => dialog.close());
    this.querySelector('[data-gallery-next]')?.addEventListener('click', () => show(selected + 1));
    this.querySelector('[data-gallery-prev]')?.addEventListener('click', () => show(selected - 1));
    dialog.addEventListener('keydown', (event) => {
      if (event.key === 'ArrowLeft') show(selected - 1);
      if (event.key === 'ArrowRight') show(selected + 1);
    });
    dialog.addEventListener('close', () => opener?.focus());
  }
}

customElements.define('buyersite-tabs', BuyersiteTabs);
customElements.define('buyersite-filter', BuyersiteFilter);
customElements.define('buyersite-gallery', BuyersiteGallery);
