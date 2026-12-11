/**
 * Creates DRAFT guides in the `posts` collection: the first articles for the website's guides hub
 * (skillsair.com/guides). Each one targets a question young Nigerians search for and links to the
 * matching school. Drafts are not public: review and edit each in Studio (Website → Posts), check
 * every fact still holds, then set Status to Published. The guide then appears on the website.
 *
 * Existing slugs are never touched. Dry run by default; nothing is written without --execute.
 * Uses the first admin user as the author (the website shows "the SkillsAir team").
 *
 * Usage:
 *   npm run seed:guides [-- --execute]
 */
import { loadEnv } from 'payload/node'
import { getPayload } from 'payload'

type Node = Record<string, unknown>

// --- Minimal markdown → Lexical: "## " heading, "### " subheading, "- " bullets, "1. " numbers,
// "> " quote, blank line between blocks, [text](/path) links and **bold** inline.
const textNode = (value: string, bold = false): Node => ({ type: 'text', text: value, format: bold ? 1 : 0, version: 1, detail: 0, mode: 'normal', style: '' })

function inline(value: string): Node[] {
  const nodes: Node[] = []
  const pattern = /\[([^\]]+)\]\(([^)]+)\)|\*\*([^*]+)\*\*/g
  let last = 0
  for (const match of value.matchAll(pattern)) {
    if (match.index! > last) nodes.push(textNode(value.slice(last, match.index)))
    if (match[1]) {
      nodes.push({ type: 'link', version: 3, fields: { linkType: 'custom', url: match[2] ?? '', newTab: false }, children: [textNode(match[1])], direction: 'ltr', format: '', indent: 0 })
    } else {
      nodes.push(textNode(match[3] ?? '', true))
    }
    last = match.index! + match[0].length
  }
  if (last < value.length) nodes.push(textNode(value.slice(last)))
  return nodes
}

const block = (type: string, extra: Node, children: Node[]): Node => ({ type, children, direction: 'ltr', format: '', indent: 0, version: 1, ...extra })

export function markdownToLexical(markdown: string): { root: Node } {
  const children: Node[] = []
  for (const chunk of markdown.trim().split(/\n\s*\n/)) {
    const lines = chunk.trim().split('\n').map((line) => line.trim())
    const first = lines[0] ?? ''
    if (first.startsWith('### ')) children.push(block('heading', { tag: 'h3' }, inline(first.slice(4))))
    else if (first.startsWith('## ')) children.push(block('heading', { tag: 'h2' }, inline(first.slice(3))))
    else if (first.startsWith('> ')) children.push(block('quote', {}, inline(lines.map((line) => line.replace(/^>\s?/, '')).join(' '))))
    else if (/^(- |\d+\. )/.test(first)) {
      const ordered = /^\d+\. /.test(first)
      children.push(
        block(
          'list',
          { listType: ordered ? 'number' : 'bullet', tag: ordered ? 'ol' : 'ul', start: 1 },
          lines.map((line, index) => block('listitem', { value: index + 1 }, inline(line.replace(/^(- |\d+\. )/, '')))),
        ),
      )
    } else children.push(block('paragraph', { textFormat: 0 }, inline(lines.join(' '))))
  }
  return { root: { type: 'root', children, direction: 'ltr', format: '', indent: 0, version: 1 } }
}

export interface GuideSeed {
  slug: string
  title: string
  excerpt: string
  school: string | null
  body: string
}

export const GUIDES: GuideSeed[] = [
  {
    slug: 'how-to-become-a-data-analyst-in-nigeria',
    title: 'How to Become a Data Analyst in Nigeria',
    school: 'School of Data',
    excerpt: 'A practical path from zero to your first data analyst role in Nigeria: the skills, tools and portfolio projects employers look for, step by step.',
    body: `
Data analysts turn messy numbers into clear decisions. Banks, fintechs, telecoms, retailers, NGOs and government agencies all collect more data than they can read, so people who can clean it, find what changed and explain it simply are useful almost everywhere. You do not need a degree in statistics to start. You need a few tools, steady practice and projects that prove you can do the work.

## What a data analyst actually does

A typical week mixes four kinds of work:

- **Collecting data** from spreadsheets, databases, survey tools or exports from apps.
- **Cleaning it**: fixing duplicates, typos, missing values and mismatched formats. This is often most of the job.
- **Analysing it**: comparing periods, finding trends, segmenting customers, spotting what is unusual.
- **Explaining it**: a short summary, a chart or a dashboard that tells a manager what to do next.

## The skills to learn, in order

1. **Excel or Google Sheets.** Sorting, filtering, formulas such as SUMIFS and XLOOKUP, pivot tables and charts. Most Nigerian companies still run on spreadsheets, so this is the fastest skill to get paid for.
2. **Basic statistics.** Averages and medians, percentages, distributions and correlation, and why correlation is not cause.
3. **SQL.** The language for pulling data out of databases. SELECT, WHERE, GROUP BY and JOIN cover most day-to-day work.
4. **A dashboard tool.** Power BI or Tableau, to build reports managers can open themselves.
5. **Communication.** Writing a three-line summary of what the numbers mean is as important as the analysis.

Python is useful later for automation and larger datasets, but it is not required for a first role.

## Build a portfolio that gets interviews

Employers want proof. Aim for three small, finished projects you can show on a phone in two minutes:

- A **sales or expenses dashboard** built from a real or realistic dataset.
- A **data cleaning project**: the messy file, the cleaned file and a short note on what you fixed.
- An **analysis with a recommendation**, for example which products, branches or customer groups to focus on, and why.

Put each one on GitHub or a simple portfolio page with a short write-up: the question, the data, what you found and what you would recommend.

## Your first 90 days

- **Weeks 1–4:** spreadsheets every day. Rebuild a few real reports from scratch.
- **Weeks 5–8:** SQL and statistics. Practise on free public datasets.
- **Weeks 9–12:** a dashboard tool and your three portfolio projects.

About 8 hours a week is enough if you are consistent. Short daily sessions beat one long weekend session.

## Getting your first role

Start where data work already exists: operations, finance, sales or customer-service teams often need someone who can build reports. Internships, freelance reporting for small businesses and volunteering for NGOs all count as experience. Share your projects on LinkedIn and explain what you learned from each.

## Learn it with structure

The [Data Analysis programme](/schools/school-of-data) at SkillsAir starts from zero, follows a guided plan of about 8 hours a week and ends with a verifiable certificate and access to internship openings from partner firms. Not sure data is the right fit? Take the [Career Match quiz](/quiz).
`,
  },
  {
    slug: 'how-to-start-a-career-in-cybersecurity-in-nigeria',
    title: 'How to Start a Career in Cybersecurity in Nigeria',
    school: 'School of Security',
    excerpt: 'Cybersecurity for complete beginners in Nigeria: what entry-level security work involves, the skills to learn first and how to practise legally.',
    body: `
Every bank transfer, mobile wallet and online form in Nigeria depends on someone keeping systems and data safe. Since the Nigeria Data Protection Act 2023, organisations also have clear legal duties to protect personal data. That makes security skills valuable well beyond tech companies.

## What entry-level security work looks like

Most people start in defensive roles, not hacking:

- **Security operations (SOC) analyst:** watching alerts, investigating unusual activity and escalating real incidents.
- **IT support with a security focus:** managing accounts, patching systems and fixing weak settings.
- **Governance, risk and compliance:** checking that policies, access rules and data protection practices are followed.
- **Security awareness:** teaching colleagues to spot phishing and scams.

## The foundations to learn first

1. **How computers and networks work.** Operating systems, IP addresses, DNS, ports and how data moves across the internet.
2. **Linux and the command line.** Many security tools run on Linux.
3. **Core security ideas.** Confidentiality, integrity and availability; authentication; encryption; common attacks such as phishing, malware and weak passwords.
4. **Logs and monitoring.** Reading system and network logs is the daily work of a SOC analyst.
5. **Incident response basics.** What to do, in what order, when something goes wrong.

## Practise legally

Only test systems you own or have written permission to test. Unauthorised access is a crime under Nigeria's Cybercrimes Act. Use legal practice platforms and labs such as TryHackMe and Hack The Box, or build your own home lab with free virtual machines.

## Certifications

Certifications help you get past CV filters. Entry-level options include CompTIA Security+ and ISC2 Certified in Cybersecurity (CC). Check the current exam price and requirements on the official sites before you pay. Practical skills and a portfolio still matter more in interviews.

## Show your work

- Write short reports on lab challenges you completed: what you found and how you would fix it.
- Document a home lab you built.
- Publish a simple security checklist for a small business.

## Learn it with structure

SkillsAir's [School of Security](/schools/school-of-security) offers Cyber Security and Ethical Hacking programmes that start from zero, with a guided plan of about 8 hours a week, a verifiable certificate and access to internship openings. Unsure which path suits you? Try the [Career Match quiz](/quiz).
`,
  },
  {
    slug: 'how-to-become-a-ui-ux-designer-in-nigeria',
    title: 'How to Become a UI/UX Designer in Nigeria',
    school: 'School of Design',
    excerpt: 'What UI/UX designers do, the skills and tools to learn first, and how to build a portfolio that gets you hired in Nigeria, even as a beginner.',
    body: `
Every app and website you use was designed by someone who decided what goes where, what happens when you tap, and how it should look. Nigerian fintechs, startups, agencies and established companies all need designers who can make products easy to use.

## UI and UX: what is the difference?

- **UX (user experience)** is how a product works: understanding users, mapping their journey and deciding the flow of screens.
- **UI (user interface)** is how it looks: layout, typography, colour, buttons and visual consistency.

Most junior roles expect a bit of both.

## The skills to learn

1. **Design fundamentals.** Layout, spacing, hierarchy, typography and colour.
2. **Figma.** The industry-standard tool for screens, prototypes and design systems. It runs in a browser.
3. **User research basics.** Asking good questions, running simple interviews and usability tests.
4. **Wireframes and user flows.** Sketching how a user moves through a task before designing the polished screens.
5. **Prototyping.** Linking screens so people can click through and test your idea.
6. **Accessibility.** Readable contrast, clear labels and tap targets that work for everyone.

## Build case studies, not just pretty screens

Hiring managers want to see how you think. A strong portfolio has two or three case studies, each covering:

- The problem and who it affects.
- What you learned from users.
- Your sketches, flows and iterations.
- The final design and what you would test next.

Redesign a real local experience you know well, such as a bill-payment flow or a school portal, and explain your choices.

## Getting experience

Offer to redesign pages for small businesses, churches, NGOs or student groups. Join design communities, ask for feedback and give it. Internships and junior roles often value a thoughtful portfolio over a long CV.

## Learn it with structure

SkillsAir's [School of Design](/schools/school-of-design) covers UI/UX and graphic design from zero, with a guided plan of about 8 hours a week, a verifiable certificate and access to internship openings. Not sure design is for you? Take the [Career Match quiz](/quiz).
`,
  },
  {
    slug: 'how-to-become-a-frontend-developer-in-nigeria',
    title: 'How to Become a Frontend Developer in Nigeria',
    school: 'School of Engineering',
    excerpt: 'A beginner roadmap to frontend development in Nigeria: HTML, CSS, JavaScript and React, the projects to build and how to land your first role.',
    body: `
Frontend developers build the part of a website or app that people see and use. If you like making things you can show to friends, and you enjoy solving small puzzles, frontend is one of the most practical ways into software.

## What you need before you start

A laptop is required for coding. Any machine that runs a modern browser and a code editor such as Visual Studio Code is enough to begin. You also need patience: most of the job is reading, testing and fixing.

## The roadmap

1. **HTML.** The structure of a page: headings, paragraphs, links, images and forms.
2. **CSS.** Layout and style: Flexbox, Grid and responsive design so pages work on phones first.
3. **JavaScript.** Making pages interactive: variables, functions, arrays, objects, events and fetching data from an API.
4. **Git and GitHub.** Saving versions of your work and sharing code. Employers will look at your GitHub.
5. **A framework.** React is widely used; learn it once your JavaScript is comfortable.
6. **Web basics.** Accessibility, performance on slow networks and how to deploy a site for free.

## Projects that prove you can do the job

- A **personal portfolio site** that loads fast on a phone.
- A **landing page** for a real local business.
- An **app that uses an API**, such as a weather, currency or news app.
- A **small React app** with several pages and saved data.

Write a short README for each: what it does, how you built it and what you would improve.

## Landing your first role

Contribute to open-source projects, build sites for small businesses and share your progress publicly. Internships and junior roles care about whether you can ship working code, explain it and learn quickly.

## Learn it with structure

SkillsAir's [School of Engineering](/schools/school-of-engineering) offers Frontend Development and other engineering programmes that start from zero, with a guided plan of about 8 hours a week, a verifiable certificate and access to internship openings. Not sure which path suits you? Try the [Career Match quiz](/quiz).
`,
  },
  {
    slug: 'can-you-learn-tech-skills-with-just-your-phone',
    title: 'Can You Learn Tech Skills With Just Your Phone?',
    school: 'School of Smartphone Creators',
    excerpt: 'Yes, for some skills. Which tech skills you can learn fully on a smartphone, which need a laptop, and how to make phone learning work for you.',
    body: `
Many young Nigerians own a smartphone long before they own a laptop. The good news: some valuable tech skills can be learned, practised and even earned from entirely on a phone. Others genuinely need a computer for part of the work. Here is how to tell the difference.

## Skills you can learn fully on a phone

- **Smartphone videography and content creation:** shooting, editing and publishing video for brands and events.
- **Mobile graphic design:** flyers, social posts and brand visuals made with mobile design apps.
- **Product management:** most of the work is thinking, planning, writing and talking to users.

## Skills that need a laptop for some of the work

- **Software development** (frontend, backend, mobile apps): you need a code editor and tools that run on a computer.
- **Data analysis:** much of it can start on a phone, but some statistics work needs desktop Excel.
- **Cybersecurity:** labs and tools usually run on a computer.

If you plan to move into one of these later, you can start with the parts that work on a phone and switch to a laptop when you have access to one.

## How to make phone learning work

1. **Learn in short sessions.** Ten to twenty minutes at a time fits a bus ride or lunch break.
2. **Use earphones** and find a quiet corner for video lessons.
3. **Watch your data.** Learn on Wi-Fi where you can, and close apps running in the background.
4. **Keep your projects organised** in folders so you can show them to clients.
5. **Practise every day,** even briefly. Consistency matters more than long sessions.

## Turn it into income

Phone-first skills are some of the quickest to turn into paid work: shooting and editing for small businesses, designing flyers for events or managing social pages. Start with people you know and build a portfolio of real work.

## Learn it with structure

SkillsAir marks every programme that works fully on a phone. See them on [Learn on your phone](/learn-on-your-phone), or explore the [School of Smartphone Creators](/schools/school-of-smartphone-creators).
`,
  },
  {
    slug: 'how-to-get-a-tech-internship-in-nigeria-with-no-experience',
    title: 'How to Get a Tech Internship in Nigeria With No Experience',
    school: null,
    excerpt: 'No experience? You can still land a tech internship in Nigeria. What employers check, how to build proof of skill and where to find openings.',
    body: `
"You need experience to get experience" is the most frustrating line in job hunting. For tech internships, the way out is proof: small, finished pieces of work that show you can do the job, even before anyone has paid you to.

## What internship employers actually check

- **Can you do the basics?** A portfolio, GitHub profile or set of projects answers this faster than a CV.
- **Can you learn?** Show steady progress: courses finished, projects improved, new tools picked up.
- **Will you show up?** Reliability, communication and following instructions matter as much as skill.
- **Can you explain your work?** Be ready to walk through a project in two minutes.

## Build proof in four weeks

1. **Pick one skill** and stick with it: data analysis, design, development, security or content creation.
2. **Finish two or three small projects** related to the roles you want.
3. **Write a short case study for each:** the problem, what you did and what you learned.
4. **Put it all in one link:** a portfolio page, a GitHub profile or a shared folder.

## Make your CV work harder

Keep it to one page. Lead with skills and projects, not hobbies. Link your portfolio at the top. Tailor it for each application using words from the job post.

## Where to find openings

- Company career pages and LinkedIn job alerts for "intern", "graduate trainee" and "junior".
- Tech communities, meetups and online groups in your city.
- Founders and small businesses that need help but have not posted a job: offer a specific piece of work.
- NYSC places of primary assignment and SIWES industrial-training placements, if you are eligible.

## Prepare for the interview

Practise explaining one project out loud. Prepare a question about the team's work. If there is a task, finish it on time and explain your choices.

## Internship access through SkillsAir

SkillsAir learners who earn their certificate unlock internship openings from partner firms. See how it works on [Outcomes](/outcomes), or take the [Career Match quiz](/quiz) to choose the right skill first.
`,
  },
  {
    slug: 'which-tech-skill-should-you-learn-first',
    title: 'Which Tech Skill Should You Learn First?',
    school: null,
    excerpt: 'Data, design, coding, security, AI or content creation? A simple way for beginners in Nigeria to choose the first tech skill that fits them.',
    body: `
Choosing your first tech skill can feel bigger than it is. You are not choosing a career for life. You are choosing where to start, and the habits you build (learning steadily, finishing projects, explaining your work) carry over to anything you learn next.

## Start with how you like to work

- **You like puzzles and patterns:** data analysis or software engineering.
- **You notice what looks good and what feels confusing:** UI/UX or graphic design.
- **You are careful and enjoy investigating:** cybersecurity.
- **You love telling stories and creating:** content creation or smartphone videography.
- **You like organising people and ideas:** product management.
- **You enjoy trying new tools:** AI automation and prompt engineering.

## Then check your situation

1. **Your device.** Some skills can be learned fully on a phone; others need a laptop for part of the work. See [Learn on your phone](/learn-on-your-phone).
2. **Your time.** About 8 hours a week is enough for steady progress in most beginner programmes.
3. **Your goal.** Freelance income tends to come fastest from content, design and spreadsheet skills. Engineering and security often take longer but open different roles.

## Avoid these traps

- **Switching skills every two weeks.** Give one skill at least three months.
- **Only watching videos.** Build something every week.
- **Waiting until you feel ready.** Share your first projects even if they are imperfect.

## Get a personal answer in three minutes

The free [Career Match quiz](/quiz) asks 15 quick questions and shows your top three tech career matches with your strengths. Then explore the [schools](/schools) to see what each programme covers.
`,
  },
  {
    slug: 'is-skillsair-legit',
    title: 'Is SkillsAir Legit? How It Works and What It Costs',
    school: null,
    excerpt: 'Straight answers about SkillsAir: who runs it, how the Access Scholarship and fees work, what you get, the refund policy and what we never promise.',
    body: `
Before you pay for any online course, you should be able to check who is behind it, what it costs and what you will actually get. Here are straight answers about SkillsAir.

## Who runs SkillsAir

SkillsAir is run by **SKILLS AIR LIMITED**, a company registered with Nigeria's Corporate Affairs Commission (**RC 9272398**), based on Osifila Street, Anifowose, Ikeja, Lagos. It was founded by Abraham Akinwumi to make quality, job-ready tech training affordable for young Africans. Read the full story on [About](/about).

## How the price works

- **Standard fee:** ₦100,000 per programme, or ₦40,000 a month.
- **Access Scholarship:** during each scholarship window, the scholarship replaces the standard fee with a small monthly subscription while you study. Your exact price shows after you apply, before you pay anything.
- **Certificate:** optional, paid separately when you finish.

The [FAQ](/faq) and the [Access Scholarship page](/scholarship) explain each part.

## What you get

- Self-paced online lessons that start from zero, designed to take about 12 weeks at about 8 hours a week.
- Projects that show what you can do.
- A **verifiable certificate**: employers can check it on the [Outcomes page](/outcomes).
- Access to internship openings from partner firms once you are certified.

## What we never promise

We do not guarantee jobs. A certificate shows what you have learned; your projects and practice do the persuading. We only show learner stories we have verified.

## Refunds

You can request a refund within 24 hours of payment, as set out in the [refund policy](/refunds).

## How to check us yourself

- Look up **RC 9272398** on the Corporate Affairs Commission's public search.
- Message us on WhatsApp and ask anything before you pay.
- Verify any SkillsAir certificate code on the [Outcomes page](/outcomes).
`,
  },
]

const execute = process.argv.includes('--execute')

async function run(): Promise<void> {
  await loadEnv()
  const { default: config } = await import('../../payload.config.js')
  const payload = await getPayload({ config })

  const admin = (await payload.find({ collection: 'users', where: { role: { equals: 'admin' } }, limit: 1, depth: 0, overrideAccess: true })).docs[0]
  if (!admin) throw new Error('No admin user found to use as the guides\' author.')
  const categories = (await payload.find({ collection: 'categories', limit: 200, depth: 0, overrideAccess: true })).docs as Array<{ id: number; name: string }>
  const normalise = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/g, '')

  for (const guide of GUIDES) {
    const existing = await payload.find({ collection: 'posts', where: { slug: { equals: guide.slug } }, limit: 1, depth: 0, overrideAccess: true })
    if (existing.docs.length) {
      console.log(`skip    ${guide.slug} (already exists)`)
      continue
    }
    const school = guide.school ? categories.find((category) => normalise(category.name) === normalise(guide.school as string)) : undefined
    if (guide.school && !school) console.log(`note    ${guide.slug}: school "${guide.school}" not found; created without a school`)
    if (!execute) {
      console.log(`would create  ${guide.slug}  (${guide.title.length} chars title, ${guide.excerpt.length} chars excerpt${school ? `, ${school.name}` : ''})`)
      continue
    }
    await payload.create({
      collection: 'posts',
      overrideAccess: true,
      data: {
        title: guide.title,
        slug: guide.slug,
        excerpt: guide.excerpt,
        content: markdownToLexical(guide.body) as never,
        author: admin.id,
        ...(school ? { categories: [school.id] } : {}),
        status: 'draft',
      } as never,
    })
    console.log(`created ${guide.slug} (draft)`)
  }
  console.log(execute ? 'Done. Review each guide in Studio, then publish it.' : 'Dry run only. Re-run with --execute to create the drafts.')
  process.exit(0)
}

// Only run when called as a script (the test imports GUIDES and markdownToLexical).
if (process.argv[1] && /seed-guides\.ts$/.test(process.argv[1])) {
  run().catch((err) => {
    console.error(err)
    process.exit(1)
  })
}
