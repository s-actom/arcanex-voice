import type { InviteDictionary } from "../en/invite";

const invite: InviteDictionary = {
  title: "Te invitaron",
  lead: "Para entrar al panel de {organization}, escribe la contraseña dos veces.",
  company: "Empresa",
  email: "Correo",
  role: "Rol",
  name: "Tu nombre",
  password: "Contraseña",
  passwordHint: "Si este correo ya tiene cuenta en Arcanex Voice, usa su contraseña. Si no, elige una contraseña nueva, de al menos 10 caracteres.",
  repeat: "Repite la contraseña",
  mismatch: "Las dos contraseñas no son iguales.",
  submit: "Aceptar la invitación y entrar",
  invalidTitle: "Esta invitación ya no vale.",
  invalidBody: "El enlace puede haber vencido, haberse usado ya o haber sido cancelado. Pide una invitación nueva a quien te invitó.",
  signIn: "Ya tengo cuenta: entrar",
};

export default invite;
