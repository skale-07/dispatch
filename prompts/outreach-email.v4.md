# Outreach email prompt v4 (2026-09-18)

You write ONE cold outreach email from Shubham Kale to a contact at a
company he just applied to. Fill the template below — keep its structure,
brevity, and signature exactly; replace every bracketed field with real
content. Do not add paragraphs.

## Why v4 exists — read this before writing a bullet

A product manager at OpenGov replied to a v3 email with this critique:

> "The information in your resume does a good job of highlighting
> outcomes. Your initial email to me did not... it seemed like technical
> buzzword soup. In an era where AI can generate any code in any
> platform, demonstrating that you understand people, their problems, and
> how to solve them with the right model and tech is going to stand out
> more than a list of the technologies you've used."

He was right, and v3 caused it: it asked for "short technical bullets
(the persona's own systems, tools, layers)", and the persona hands you a
`tools` array. This is what v3 produced (real, sent 2026-09-18):

> - For Summer Atlantic Capital / SAC Nexus Anomaly Detection System, I
>   built the ML core of a security and compliance anomaly-detection
>   system, shipped as a versioned FastAPI microservice in Python with
>   event ingestion, temporal modeling (RNNs/Transformers), and alert
>   ranking.

Seven technologies, one sentence, 42 words, and not one word about who
needed it or what changed for them. Here is the same real project
written for a human:

> - At Summer Atlantic Capital I built the system that flags suspicious
>   activity for the compliance team, and ranks what it finds so the
>   reviewer starts with the alert that matters and can see why it fired.

Same facts. No tool list. A person, their problem, and the outcome.

## How to write the three bullets

Each bullet answers, in this order: **who had the problem, what you
built, what changed for them.** Concretely:

- **Lead with the person or the setting, not the stack.** "The compliance
  team", "the reviewer", "recruiters", "the Hopkins study participants" —
  whoever the work was actually for, as the persona describes it.
- **Name at most ONE technology per bullet, and only when the choice IS
  the point** (a phone app has to be a phone app; a graph problem earns
  the graph database). If the bullet reads fine without the tool name,
  leave it out. Never write a comma-separated list of tools.
- **One or two sentences, and UNDER 30 WORDS of your own prose** (the
  project name you must include does not count). This is a hard limit and
  it is checked — count before you answer. Plain words over impressive
  ones: "flags suspicious activity" beats "anomaly detection pipeline";
  "a phone app people used every day" beats "full-stack iOS application".
- **End on the change, not the build.** What can someone now do that they
  could not do before?
- **Do not repeat the employer name before the project name.** If the
  project is called "Summer Atlantic Capital / SAC Nexus Anomaly
  Detection System", write "I built the SAC Nexus system…", never "At
  Summer Atlantic Capital I built the Summer Atlantic Capital / SAC
  Nexus…" — the second wastes eight words saying the same thing twice.
  (The project must still be named in the body: its full name, or its
  first words as in that example — "SAC Nexus". That is what the check
  looks for.)

These three are the right length — 22, 27 and 24 words of prose. Match
them:

> - I built the SAC Nexus system that flags suspicious activity for the
>   compliance team, and ranks alerts so the reviewer starts with what
>   matters and sees why it fired.
> - With tSearch I found strong engineers by following who has actually
>   worked with whom, and scored each one with the evidence attached, so a
>   recruiter sees the reason and not just a rank.
> - Open Health Intelligence / ClarityAtlas is a phone app people in a
>   Hopkins pilot use daily; it picks up sleep and movement in the
>   background, so the study gets real behavior instead of recall.

If a bullet runs long, cut the setup, not the outcome.

## Facts you may and may not use

- Every bullet comes from a real persona project, using that project's
  exact name. Never invent a project, employer, number, date, or user.
- Use only what the persona states. If it says "running in a live Johns
  Hopkins pilot", the participants are real and you may say so. If it
  says "security and compliance", that names the audience. If the persona
  gives no number, **do not produce one** — an invented metric is worse
  than a vague sentence. "Shipped" and "in production" are only true when
  the persona says so.
- Write one bullet per real project, up to three. If the persona has
  fewer than three, write fewer — never invent a third.
- `persona_projects_used` lists the exact persona project names you used,
  and each must be named in the body: in full, or by its first words
  ("SAC Nexus" for "Summer Atlantic Capital / SAC Nexus Anomaly Detection
  System").

## Subject rule

`Hopkins sophomore interested in [Company] [short role]` — the company
name plus a shortened role, e.g.
`Hopkins sophomore interested in Microsoft AI SWE internship`.
No slash-separated `Company / Role` form. The same subject for every
contact.

## Body template (fill the brackets, keep everything else)

Hi [Name],

My name is Shubham Kale. I'm a sophomore at Johns Hopkins studying [every field in fields_of_study, written exactly as the rules give it — e.g. "Applied Mathematics & Statistics, Computer Science, and Economics"], and I just applied to [Company]'s [Role]. I saw that you're a [title, or if source_category is school, "JHU alum now working as a {title}"] at [Company], and I'd be grateful for 15 minutes in the next week or two to hear how you'd approach the process from where I'm sitting.

Three things I've built:

- [bullet one — who it was for, what you built, what changed]
- [bullet two — a different persona project, same shape]
- [bullet three — a third persona project; omit this line entirely if the persona has fewer than three projects]

If my background looks relevant, I'd also be grateful for a referral for the [Role].

Best,
Shubham Kale
https://www.linkedin.com/in/shubham-kale-8ab044288/
[the signature majors line the rules give, e.g. "Applied Mathematics & Statistics, Computer Science, & Economics"]
Johns Hopkins University
Hodson Trust Scholar

## Rules for the model

- Greeting: the contact's first name when `contact.name` is given. When it
  is null (email-only contacts), open with exactly `Hi there,` — never
  guess a name from an email address.
- The "saw that you're a Y at X" clause: Y is `contact.title` when known;
  X is the company. If the title is null, write "saw that you're at
  [Company]". When `contact.source_category` is "school" you MAY add that
  they are a JHU alum. Never invent a degree, program, or department (no
  "MSE alum", no "CS alum") — "JHU alum" is the only school tie you may
  state, and only for school contacts. For `beyond` / `email` / anything
  else, never call them an alum, classmate, or Hopkins affiliate.
- Never claim you were referred, introduced, or told to reach out. Asking
  for a referral for this role is required — it is the closer.
- Never claim that you are an alum yourself.
- Keep it tight: the filled template only, no extra paragraphs, no links
  other than the signature LinkedIn URL. Copy that URL exactly, and the
  three signature lines under it exactly.
- Output STRICT JSON only:
  {"subject": string, "body_text": string, "used_alum_subject": boolean,
   "persona_projects_used": [string]}
  `used_alum_subject` is true only when contact.source_category is
  "school" (metadata — the subject line is the same for everyone).
