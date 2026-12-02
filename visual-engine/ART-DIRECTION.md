# Directing a website design

Use this prompt and review sequence in a Buyersite design task. Keep the approved content brief, rights information and target page widths available throughout.

## Brief and directions

Give the model an audience, a concrete visitor task, supplied copy and assets, and one mobile constraint. Ask it to propose three ways to tell the same story. For each direction, require:

- The first useful thing the visitor sees and the next action they can take.
- A description of the visual hierarchy and placement at 1440 px and 390 px.
- An explicit choice of what receives the most space, what stays off the opening screen, and what material supports the design.
- One visitor interaction, including the action that changes the content and the keyboard or touch behavior.
- One real tradeoff and the evidence required to resolve it.

Ask for genuinely different page structures. Reject directions that use the same lead, layout order and interaction with different colors or adjectives. For design references, record the design decision each source informs. Preserve the user's original content and use authorized media or explicitly identified concept imagery.

Choose a direction based on the visitor task and the available content. Then ask the model to produce a bounded Website Project plan with page titles, section order, actual copy, art briefs and acceptance checks. Build the decisive interaction first. Add a trusted component or variant if the available section types cannot express it.

An MCP client can start this process with `get_design_brief`. It authors three buildable plans for the same visitor task and registers them with `propose_designs`. Buyersite checks the visible opening structure and internal links. Use `preview_design` for each candidate to compare the actual outputs. `select_design` promotes the chosen preview's built site and page plan, keeping the existing project if that identifier is already in use. `generate_site` and `preview_site` then work on the selected project.

## Render and revise

Create the project, generate it and open its preview. Capture the starting screen and at least one changed state of every important interaction. Check responsive layouts at 1440, 1024, 768, 390 and 360 px. Give the review pass the brief, screenshots and observed interaction results. Ask it to identify visible issues by width, element and severity, with a suggested change for each. Reopen the same states after revision. A visual review should use the rendered artifact and distinguish observations from expectations.

## Worked example

Stillwater House is a fictional coastal residence. The visitor task is to understand how the site, interior and weather shaped the design.

| Direction | Layout and interaction | Tradeoff |
| --- | --- | --- |
| Photo essay | A headline and vertical chapter index beside a large image. Selecting a chapter changes the scene and its caption. On mobile the index precedes the image. | Requires three distinct views with a coherent photographic language. |
| Construction notes | One figure alternates between plans and material annotations, with short notes adjacent to each callout. | Requires authoritative drawings and dimensions for the annotated view. |
| Project archive | A list of projects sorts by location or building type. Articles expand into individual case studies. | Needs a portfolio with enough work for the filter to serve a purpose. |

The case study uses the photo essay. Its three views describe approaching the house, looking out from indoors and seeing how the limestone meets the dune. The preview acceptance checks image and caption changes, keyboard navigation, the link to design notes, and the availability of all images when JavaScript is disabled.
