const invite = {
  title: "You have been invited",
  lead: "To join the panel of {organization}, enter the password twice.",
  company: "Company",
  email: "E-mail",
  role: "Role",
  name: "Your name",
  password: "Password",
  passwordHint: "If this e-mail already has a Arcanex Voice account, use its password. If not, choose a new password, at least 10 characters long.",
  repeat: "Repeat the password",
  mismatch: "The two passwords are not the same.",
  submit: "Accept the invite and sign in",
  invalidTitle: "This invite is no longer valid.",
  invalidBody: "The link may have expired, been used already or been cancelled. Ask whoever invited you for a new one.",
  signIn: "I already have an account: sign in",
};

export default invite;
export type InviteDictionary = typeof invite;
