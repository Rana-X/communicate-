/**
 * Spanish message templates (informal "tú"). Every outbound text comes from a template.
 * Flagged for native-speaker review with Farming Hope staff (spec E3).
 */
import type { TemplateId } from "./index.js";

export const es: Record<TemplateId, string> = {
  consent_ask: "Hola {name}, soy {staff} de {org}. ¿Podemos mandarte unos mensajes cortos sobre tu trabajo (más o menos al mes y a los 3, 6 y 12 meses)? El equipo lee las respuestas; quienes nos financian solo ven totales. Es opcional. Responde SÍ o NO. Responde ALTO cuando quieras. Pueden aplicarse tarifas de mensajes y datos.",
  consent_nudge: "Hola {name}, soy {staff} otra vez. ¿Está bien mandarte unos mensajes sobre tu trabajo? Responde SÍ o NO.",
  consent_yes: "¡Gracias {name}! Te escribiremos de vez en cuando. Responde ALTO cuando quieras.",
  consent_retry: "Perdón {name}, no te entendí. Responde SÍ para recibir los mensajes sobre tu trabajo, o NO o ALTO para no recibirlos.",
  checkin_ask: "Hola {name}, soy {staff}. ¡Ya hace {months} que te graduaste! ¿Sigues trabajando en {employer}? Responde SÍ o NO.",
  checkin_ask_open: "Hola {name}, soy {staff}. ¡Ya hace {months} que te graduaste! ¿Estás trabajando ahora? Responde SÍ o NO.",
  ask_job: "¡Qué bien! ¿Dónde trabajas y cuál es tu puesto?",
  nudge1: "Hola {name}, solo para saber: ¿sigues trabajando en {employer}? Con SÍ o NO basta.",
  nudge2: "Último intento de {staff}: ¿sigues en {employer}? Responde 1 sí / 2 no.",
  nudge1_open: "Hola {name}, solo para saber: ¿estás trabajando ahora? Con SÍ o NO basta.",
  nudge2_open: "Último intento de {staff}: ¿estás trabajando ahora? Responde 1 sí / 2 no.",
  ask_wage: "¡Qué bien! ¿Más o menos cuánto ganas por hora y cuántas horas a la semana? (Por ejemplo: 22, 30 horas)",
  ask_how: "Gracias. ¿Cómo te va en el trabajo? ¿Te podemos ayudar en algo?",
  offer_menu: "¡Gracias {name}! ¿Te sirve algo de esto? Responde 1 para saber cuánto ganan en promedio otros egresados en trabajos parecidos, 2 para ofertas de trabajo, 3 para conocer a otro egresado.",
  lost_job_ack: "Lo siento mucho, {name}. Ya le avisé al equipo y alguien te va a contactar pronto. Mientras tanto: responde 1 para saber cuánto se gana en promedio, 2 para ofertas de trabajo, 3 para conocer a otro egresado.",
  offer_pay_soon: "Todavía no tenemos suficientes respuestas para dar un promedio justo. Te avisamos cuando lo tengamos.",
  offer_leads_soon: "Listo. El equipo te va a mandar ofertas de trabajo de empleadores aliados.",
  intro_requested: "¡Qué bien! El equipo va a buscar a alguien con quien te convenga hablar. Puede tardar una semana. Si no hay nadie por ahora, te avisamos.",
  thanks_review: "¡Gracias, {name}! Alguien del equipo lo va a leer y te contacta si hace falta.",
  stop_confirm: "Ya no te mandaremos más mensajes. Si cambias de opinión, responde VOLVER o START.",
  start_confirm: "¡Qué gusto tenerte de vuelta, {name}! Responde ALTO cuando quieras.",
  help_info: "Soy {staff} de {org} y te escribo sobre tu trabajo. Llama o escribe al {staffPhone}. Responde ALTO para no recibir más mensajes.",
  non_text: "¡Gracias! ¿Puedes escribir tu respuesta, o llamarnos al {staffPhone}?",
  crisis: "{name}, si estás en peligro llama al 911. Llama o escribe al 988 a cualquier hora para hablar con alguien. Este número no se revisa las 24 horas, pero ya le avisé al equipo y alguien te va a contactar: {staffPhone}.",
};
