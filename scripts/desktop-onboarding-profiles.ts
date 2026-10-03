/**
 * Synthetic people for the onboarding run (desktop-onboarding-e2e.ts).
 *
 * Six invented profiles: three ordinary ones, and three chosen to stress
 * the wizard and the copy-to-device step where real people will —
 * someone who answers only what is required, someone whose name, phone,
 * address and file names are not plain ASCII, and someone who stops half
 * way, comes back, and changes their mind. Nobody here is a real person;
 * every address is at a reserved domain and every phone number is in a
 * range reserved for fiction.
 */

export type Role = {
  company: string;
  title: string;
  location?: string;
  startMonth?: string;
  startYear?: string;
  endMonth?: string;
  endYear?: string;
  current?: boolean;
  remote?: boolean;
  summary?: string;
};

export type SelfIdChoice = { answer: string } | { answers: string[] } | "prefer-not";

export type Synthetic = {
  slug: string;
  kind: "normal" | "edge";
  /** What this person is here to exercise. */
  tests: string;
  identity: { first: string; last: string; middle?: string; preferred?: string; contactEmail?: string; linkedin?: string; github?: string; website?: string };
  contact: { phone: string; address1?: string; address2?: string; city: string; region?: string; postal?: string; country: string };
  education: {
    school: string;
    degree?: string;
    field?: string;
    startMonth?: string;
    startYear?: string;
    gradMonth?: string;
    gradYear?: string;
    gpa?: string;
    additional?: string;
    more?: Array<{ school: string; degree?: string; field?: string; gradYear?: string }>;
  };
  experience?: { currentCompany?: string; skills?: string; roles?: Role[] };
  documents: { resumes: Array<{ variant: string; filename: string }>; defaultVariant?: string; transcript?: string };
  eligibility: {
    workAuth: "us_citizen" | "permanent_resident" | "visa_holder" | "needs_sponsorship" | "other";
    sponsorship: "Yes" | "No";
    relocation?: "Yes" | "No";
    covenants?: "Yes" | "No";
    yesNo?: Record<string, "Yes" | "No">;
    text?: Record<string, string>;
  };
  compensation?: { howHeard?: string; fallbacks?: string; text?: Record<string, string> };
  about: string;
  selfId?: { fields: Record<string, SelfIdChoice>; withdrawBeforeFinishing?: boolean };
  persona?: {
    headline: string;
    school: string;
    classYear: string;
    majors: string;
    projects: Array<{ name: string; tools?: string; summary: string; tags?: string }>;
    skills?: string;
    interests?: string;
  };
  preferences: { titles: string; locations?: string; remote?: "remote" | "hybrid" | "onsite" | "any"; types?: string[]; minSalary?: string };
  /** Close the app after the education step and come back. */
  interrupted?: boolean;
  /** After coming back, change this before finishing. */
  secondThoughts?: { preferred: string };
};

const ABOUT_MAYA =
  "I'm a junior studying computer science at the University of Pittsburgh. I like building small tools that remove " +
  "tedious work, and I check my own work before I call it done. Last summer I interned on a payments team and shipped " +
  "a reconciliation job that replaced a weekly spreadsheet. I'm looking for a software engineering internship for " +
  "summer 2027 where I can keep working on backend systems.";

export const PROFILES: Synthetic[] = [
  {
    slug: "maya",
    kind: "normal",
    tests: "an ordinary undergraduate: one school, one internship, a citizen, everything the form asks for",
    identity: { first: "Maya", last: "Okafor", middle: "Ada", preferred: "Maya", linkedin: "https://www.linkedin.com/in/maya-okafor-test", github: "https://github.com/maya-okafor-test" },
    contact: { phone: "+1 412 555 0148", address1: "4200 Fifth Ave", city: "Pittsburgh", region: "PA", postal: "15260", country: "United States" },
    education: { school: "University of Pittsburgh", degree: "B.S.", field: "Computer Science", startMonth: "August", startYear: "2023", gradMonth: "May", gradYear: "2027", gpa: "3.7" },
    experience: {
      skills: "Python, TypeScript, SQL, Git, PostgreSQL",
      roles: [{ company: "Northwind Payments", title: "Software Engineering Intern", location: "Pittsburgh, PA", startMonth: "May", startYear: "2026", endMonth: "August", endYear: "2026", summary: "Built a nightly reconciliation job in Python that replaced a weekly manual spreadsheet." }],
    },
    documents: { resumes: [{ variant: "general", filename: "Maya_Okafor_Resume.pdf" }] },
    eligibility: { workAuth: "us_citizen", sponsorship: "No", relocation: "Yes", covenants: "No", yesNo: { age_over_18: "Yes", consent_agreement: "Yes" }, text: { education_level: "Bachelor's", start_availability: "May 2027" } },
    compensation: { howHeard: "LinkedIn", fallbacks: "Company website, Job board" },
    about: ABOUT_MAYA,
    preferences: { titles: "Software Engineering Intern, Backend Engineering Intern", locations: "Pittsburgh, New York, Remote", remote: "any", types: ["internship"] },
  },
  {
    slug: "daniel",
    kind: "normal",
    tests: "a transfer student: two schools, two jobs, a transcript, a second resume variant, an outreach persona",
    identity: { first: "Daniel", last: "Reyes", preferred: "Dani", contactEmail: "daniel.reyes@example.org", linkedin: "https://www.linkedin.com/in/daniel-reyes-test" },
    contact: { phone: "+1 512 555 0177", address1: "110 Inner Campus Dr", address2: "Apt 12B", city: "Austin", region: "TX", postal: "78712", country: "United States" },
    education: {
      school: "University of Texas at Austin",
      degree: "B.S.",
      field: "Electrical and Computer Engineering",
      startYear: "2024",
      gradYear: "2027",
      gpa: "3.52",
      additional: "Minor in Business",
      more: [{ school: "Austin Community College", degree: "A.S.", field: "Engineering", gradYear: "2024" }],
    },
    experience: {
      currentCompany: "Lone Star Robotics",
      skills: "C++, Python, Embedded C, ROS, Verilog, MATLAB",
      roles: [
        { company: "Lone Star Robotics", title: "Firmware Intern", location: "Austin, TX", startMonth: "January", startYear: "2026", current: true, summary: "Write and test motor-controller firmware; cut boot time by a third." },
        { company: "UT Makerspace", title: "Lab Assistant", location: "Austin, TX", startYear: "2025", endYear: "2025", summary: "Ran equipment trainings and kept the 3D printers working." },
      ],
    },
    documents: { resumes: [{ variant: "general", filename: "Reyes_Daniel_General.pdf" }, { variant: "embedded", filename: "Reyes_Daniel_Embedded.pdf" }], defaultVariant: "general", transcript: "Reyes_Transcript.pdf" },
    eligibility: { workAuth: "permanent_resident", sponsorship: "No", relocation: "No", yesNo: { age_over_18: "Yes", availability_full_time: "Yes", security_clearance: "No" }, text: { education_level: "Bachelor's", remote_or_onsite: "Hybrid or on-site", internship_term: "Summer 2027", hours_per_week: "40" } },
    compensation: { howHeard: "University career fair", text: { salary_expectations: "Open; around the posted range" } },
    about:
      "I'm an electrical and computer engineering student at UT Austin, a transfer from Austin Community College. I work " +
      "part-time writing firmware for motor controllers, and I like the part of the job where the hardware finally does " +
      "what the code says. I'm looking for an embedded or firmware internship for summer 2027.",
    persona: {
      headline: "ECE junior at UT Austin who writes firmware for motor controllers",
      school: "University of Texas at Austin",
      classYear: "2027",
      majors: "Electrical and Computer Engineering",
      projects: [{ name: "Brushless motor controller", tools: "C, STM32, CAN", summary: "Wrote the control loop and CAN interface for a three-phase motor controller used on a student robot.", tags: "firmware, embedded" }],
      skills: "C, C++, embedded systems",
      interests: "robotics, electric vehicles",
    },
    preferences: { titles: "Firmware Intern, Embedded Software Intern", locations: "Austin, Dallas", remote: "onsite", types: ["internship", "part_time"], minSalary: "45000" },
  },
  {
    slug: "aisha",
    kind: "normal",
    tests: "a master's student on a visa who needs sponsorship and chooses to answer self-identification",
    identity: { first: "Aisha", last: "Rahman", github: "https://github.com/aisha-rahman-test", website: "https://aisha.example.org" },
    contact: { phone: "+1 617 555 0123", city: "Boston", region: "MA", postal: "02115", country: "United States" },
    education: { school: "Northeastern University", degree: "M.S.", field: "Data Science", startYear: "2025", gradYear: "2027", gpa: "3.9", more: [{ school: "BRAC University", degree: "B.Sc.", field: "Computer Science", gradYear: "2023" }] },
    experience: { skills: "Python, R, PyTorch, SQL, Spark, Tableau", roles: [{ company: "Delta Analytics Ltd", title: "Data Analyst", location: "Dhaka", startYear: "2023", endYear: "2025", summary: "Built churn models and the dashboards the sales team used every week." }] },
    documents: { resumes: [{ variant: "general", filename: "Aisha-Rahman-CV.pdf" }] },
    eligibility: { workAuth: "visa_holder", sponsorship: "Yes", relocation: "Yes", covenants: "No", yesNo: { age_over_18: "Yes" }, text: { education_level: "Master's" } },
    about:
      "I'm a data science master's student at Northeastern with two years of work as a data analyst before graduate school. " +
      "I'm strongest at turning a vague business question into a model someone can actually use, and at explaining what " +
      "the model cannot tell you. I'm on an F-1 visa and will need sponsorship after my practical training period.",
    selfId: {
      fields: {
        gender: { answer: "Female" },
        race_ethnicity: { answers: ["Asian"] },
        hispanic_latino: { answer: "No" },
        veteran_status: { answer: "I am not a protected veteran" },
        disability_status: "prefer-not",
        pronouns: { answer: "She/her" },
      },
    },
    preferences: { titles: "Data Scientist, Machine Learning Engineer, Data Analyst", locations: "Boston, New York, Seattle", remote: "hybrid", types: ["full_time", "internship"] },
  },
  {
    slug: "min",
    kind: "edge",
    tests: "the bare minimum: only what is required, every optional step skipped, an about-me of exactly the minimum length",
    identity: { first: "Jo", last: "Li" },
    contact: { phone: "5550100", city: "Ames", country: "USA" },
    education: { school: "ISU" },
    documents: { resumes: [{ variant: "general", filename: "cv.pdf" }] },
    eligibility: { workAuth: "us_citizen", sponsorship: "No" },
    // Exactly 80 characters: the least the wizard and the database both accept.
    about: "I study agronomy at Iowa State and want a summer research internship in 2027 ok.",
    preferences: { titles: "Research Intern" },
  },
  {
    slug: "zoe",
    kind: "edge",
    tests: "text that is not plain ASCII: accents, an apostrophe and a hyphen in the name, a UK phone and address, quotes and commas in answers, a file name with spaces and symbols, declining every self-identification question",
    identity: { first: "Zoë", last: "O'Connor-Nguyễn", middle: "Màiri", preferred: "Zo", contactEmail: "zoe.oconnor+jobs@example.co.uk", website: "https://zoë.example.org/portfolio?ref=cv&lang=en" },
    contact: { phone: "+44 20 7946 0958", address1: "Flat 3, 221B Baker Street", address2: "c/o Mrs. Hudson", city: "London", region: "Greater London", postal: "NW1 6XE", country: "United Kingdom" },
    education: {
      school: "École Polytechnique Fédérale de Lausanne (EPFL)",
      degree: "MSc",
      field: "Robotics, Systems & Control",
      startMonth: "September",
      startYear: "2025",
      gradMonth: "July",
      gradYear: "2027",
      gpa: "5.6",
      additional: "Minor: \"Science, Technology & Society\"",
      more: [
        { school: "Trinity College Dublin", degree: "B.A.I.", field: "Mechanical & Manufacturing Engineering", gradYear: "2025" },
        { school: "Lycée Français de Hô Chi Minh-Ville", gradYear: "2021" },
      ],
    },
    experience: {
      skills: "C++, Python, ROS 2, MATLAB/Simulink, \"control theory\", SolidWorks, LaTeX, français, tiếng Việt",
      roles: [{ company: "Müller & Søn Robotik GmbH", title: "Werkstudentin — Regelungstechnik", location: "Zürich", startMonth: "February", startYear: "2026", current: true, remote: true, summary: "Tuned a cascaded PID + feed-forward controller; overshoot went from 12% to <2%. Wrote the test rig's \"hardware-in-the-loop\" harness." }],
    },
    documents: { resumes: [{ variant: "general", filename: "Zoë O'Connor – CV (final) #2.pdf" }] },
    eligibility: { workAuth: "other", sponsorship: "Yes", relocation: "Yes", covenants: "No", text: { closest_location: "London, or Zürich — whichever the role's team is in", start_availability: "1 Sept 2027 (after thesis defence)" } },
    compensation: { howHeard: "Referral", fallbacks: "Friend / colleague, Other", text: { referral_name: "Dr. Seán Ó Briain", salary_expectations: "£45,000–£52,000, or CHF equivalent; negotiable" } },
    about:
      "I'm a robotics master's student at EPFL — Irish-Vietnamese, raised between Dublin and Hô Chi Minh-Ville — and I work " +
      "part-time on control systems at a small robotics firm in Zürich. I care about controllers that behave when the " +
      "model is wrong: my thesis is on \"robust tracking under actuator saturation\". I'm looking for a controls or " +
      "robotics role from September 2027, ideally in London or Zürich; I'd need a Skilled Worker visa for the UK. " +
      "Things I'm proud of: cutting overshoot on a production axis from 12% to under 2%, & teaching first-years to " +
      "solder without burning themselves. Languages: English, français, tiếng Việt, a little Deutsch.",
    selfId: {
      fields: {
        gender: "prefer-not",
        gender_identity: "prefer-not",
        race_ethnicity: "prefer-not",
        hispanic_latino: "prefer-not",
        sexual_orientation: "prefer-not",
        transgender: "prefer-not",
        veteran_status: "prefer-not",
        disability_status: "prefer-not",
        pronouns: "prefer-not",
      },
    },
    preferences: { titles: "Controls Engineer, Robotics Engineer (R&D), Graduate Engineer", locations: "London, Zürich, Remote (EU)", remote: "hybrid", types: ["full_time"], minSalary: "45,000" },
  },
  {
    slug: "sam",
    kind: "edge",
    tests: "stopping half way and coming back: the app is closed after three steps and reopened; then a changed answer, a second resume made the default, and self-identification switched on and then withdrawn",
    identity: { first: "Samuel", last: "Adeyemi", preferred: "Sam" },
    contact: { phone: "+1 404 555 0166", city: "Atlanta", region: "GA", country: "United States" },
    education: { school: "Georgia Institute of Technology", degree: "B.S.", field: "Industrial Engineering", gradYear: "2026" },
    experience: { skills: "Excel, SQL, Python, Tableau, Lean Six Sigma" },
    documents: { resumes: [{ variant: "general", filename: "Sam_Adeyemi_v1.pdf" }, { variant: "ops", filename: "Sam_Adeyemi_Operations.pdf" }], defaultVariant: "ops" },
    eligibility: { workAuth: "us_citizen", sponsorship: "No", relocation: "Yes" },
    about:
      "I'm a senior in industrial engineering at Georgia Tech. I like finding the step in a process that everyone has " +
      "stopped noticing is slow. I'm looking for a full-time operations or supply-chain analyst role starting summer 2026.",
    selfId: { fields: { gender: { answer: "Male" }, veteran_status: { answer: "I am not a protected veteran" } }, withdrawBeforeFinishing: true },
    preferences: { titles: "Operations Analyst, Supply Chain Analyst", locations: "Atlanta", types: ["full_time"] },
    interrupted: true,
    secondThoughts: { preferred: "Samuel" },
  },
];
