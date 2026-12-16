import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { CardVM, ResultCardComponent } from './result-card.component';

function card(overrides: Partial<CardVM> = {}): CardVM {
  return {
    id: '0:Dune',
    title: '<em>Dun</em>e',
    plainTitle: 'Dune',
    subtitle: '',
    meta: '',
    matchPercent: null,
    lang: null,
    imageUrl: null,
    imageStyle: 'poster',
    detailUrl: 'https://example.org/dune',
    ...overrides,
  };
}

async function render(vm: CardVM): Promise<HTMLElement> {
  const fixture = TestBed.createComponent(ResultCardComponent);
  fixture.componentRef.setInput('card', vm);
  fixture.componentRef.setInput('density', 'comfortable');
  await fixture.whenStable();
  return fixture.nativeElement as HTMLElement;
}

describe('ResultCardComponent', () => {
  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [ResultCardComponent],
      providers: [provideZonelessChangeDetection()],
    }).compileComponents();
  });

  it('labels the stretched link with the plain title, not the highlighted markup', async () => {
    const el = await render(card());
    expect(el.querySelector('.card-link')?.getAttribute('aria-label')).toBe('Open “Dune” (opens in a new tab)');
  });

  it('keeps markup-looking text in the plain title as literal text', async () => {
    const el = await render(card({ title: '&lt;scr&lt;script&gt;ipt&gt;', plainTitle: '<scr<script>ipt>' }));
    expect(el.querySelector('.card-link')?.getAttribute('aria-label')).toBe('Open “<scr<script>ipt>” (opens in a new tab)');
    expect(el.querySelector('script')).toBeNull();
  });

  it('renders no link when the source has no detail page', async () => {
    const el = await render(card({ detailUrl: null }));
    expect(el.querySelector('.card-link')).toBeNull();
  });
});
