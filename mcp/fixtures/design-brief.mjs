const section = (component, content, variant) => ({ component, content, ...(variant ? { variant } : {}) });
const home = (...sections) => [{ id: 'home', path: '/', title: 'Relaydesk', purpose: 'Help team leads evaluate a handoff workflow.', sections }];
const handoff = { title: 'Handoff checklist', body: 'Name the next owner, write the context and agree on the next checkpoint.' };
const faq = section('faq-list', { anchor: 'questions', heading: 'Decisions before you start', items: [
  { title: 'Who owns the next action?', body: 'The handoff names a single owner and records the checkpoint.' },
] });

export const designProposal = {
  projectId: 'handoff-demo', name: 'Relaydesk', siteType: 'saas',
  business: 'A workspace for teams to pass project decisions between shifts.',
  audience: 'Team leads planning fewer dropped handoffs',
  visitorTask: 'Understand how to give the next shift an actionable handoff.',
  directions: [
    {
      directionId: 'walkthrough', title: 'Interactive walkthrough', rationale: 'Let the visitor step through a handoff directly on the opening screen.',
      tradeoff: 'The workflow leads. Pricing appears later in the journey.',
      pages: home(section('hero-split', {
        heading: 'A handoff the next shift can use', body: 'Explore the steps in a shift handoff.',
        ctaLabel: 'Common questions', ctaHref: '#questions', items: [
          { title: 'Context', body: 'Put the last decision and its reason beside the open item.' },
          { title: 'Ownership', body: 'Name the next owner and set the next checkpoint.' },
        ],
      }, 'interactive'), faq),
    },
    {
      directionId: 'checklist', title: 'Editorial checklist', rationale: 'Give the visitor a checklist they can read and apply before seeing the product.',
      tradeoff: 'The guidance works without an interactive demo.',
      pages: home(section('intro-statement', { heading: 'Keep the next action clear', body: 'Write for the person starting the next shift.' }),
        section('process-steps', { heading: 'Before you end a shift', items: [handoff] }), faq),
    },
    {
      directionId: 'compare', title: 'Comparison first', rationale: 'Let leads see which parts of the process can be captured in one place.',
      tradeoff: 'The route to specifics is direct. The opening has less narrative context.',
      pages: home(section('hero-editorial', { heading: 'See what each handoff includes', body: 'Compare the artifacts that accompany the work.' }),
        section('feature-grid', { heading: 'Find the right artifact', items: [
          { ...handoff, category: 'Checklist' }, { title: 'Decision note', body: 'Record the current decision and why it was made.', category: 'Decision' },
        ] })),
    },
  ],
};
