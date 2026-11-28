# Still There? — guía para el equipo (una página)

**Responsable:** ______________ · **Ayuda técnica:** ______________ (tel. ______________)
Llena esto el primer día. Versión en inglés: [runbook.md](runbook.md).

## Qué hace

- Les manda mensajes a los graduados al **mes, 3 meses, 6 meses y al año** de graduarse. En español o inglés.
- Pregunta: ¿sigues trabajando? ¿dónde? ¿cuánto te pagan? ¿cuántas horas? Y les da algo a cambio (promedios de pago, ofertas de trabajo, conocer a otro graduado).
- Solo escribe a quien dijo **que sí** a los mensajes. Nunca a quien tiene marcado **Do Not Contact**.
- Guarda las respuestas en Airtable, en la tabla **`Bot· Check-ins`**. Te manda tareas en **monday.com**.
- Solo cambia tus columnas de seguimiento **cuando tú le das Approve**.
- Manda mensajes solo de 9am a 8pm. De noche nadie lo está vigilando.

## Prenderlo y apagarlo

- Vive en la **Mac mini** de Farming Hope. La Mac tiene que estar **prendida y con sesión abierta**.
- **Prender:** abre Terminal → escribe `cd still-there` → Enter → escribe `npm start` → Enter. (verify: el arranque automático viene después)
- **Parar:** haz clic en la ventana de Terminal → presiona **Control + C**.
- Si se fue la luz: entra a la Mac con tu contraseña y vuelve a prenderlo.

## Tus tareas en monday.com

| Tarea | Qué significa | Qué haces |
|---|---|---|
| **lost_job** | Perdió el trabajo o no está trabajando. | Llámale pronto. Pásale ofertas de trabajo. Marca Done. |
| **needs_help** | Pidió ayuda o escribió algo de crisis. **Urgente.** | Llámale **hoy**. Si hay peligro → 911. Crisis → 988. Marca Done. |
| **review** | El bot no estaba seguro (pago raro, respuesta confusa). | Abre la fila en Airtable. Corrige `Staff: Employed` / `Staff: Wage`. Luego Approve o Reject. |
| **intro_approve** | Quiere conocer a otro graduado. | ¿Es seguro juntarlos? Aprueba o di que no en la tarea. Sin ti **y** sin el sí de los dos, no hay presentación. (verify: que la aprobación regrese al bot viene después) |
| **gift_card** | Terminó su seguimiento. | Mándale la tarjeta de regalo. Marca tú `Visa Gift Card sent?` en Airtable. Marca Done. |

También puedes ver: **wrong_number** (corrige el teléfono en Airtable) y **sync_error** (llama a ayuda técnica).

## Aprobar un seguimiento en Airtable

1. Abre la tabla **`Bot· Check-ins`** → vista **To approve**.
2. Lee el **Summary**. ¿Está bien?
3. ¿Algo está mal? Pon lo correcto en **`Staff: Employed`** o **`Staff: Wage`**. Lo tuyo manda.
4. Elige en **Decision**:
   - **Approve** — llena tus columnas de 3 meses (o 1, 6, 12). **Solo celdas vacías.**
   - **Approve + overwrite** — también cambia lo que ya estaba. Úsalo poco.
   - **Reject** — no cambia nada en tu tabla.
5. Espera unos minutos. **Write-back** dice `done`.
6. `conflict` = la celda ya tenía otra respuesta. Revísala. Corrígela a mano o elige Approve + overwrite.

## Si algo falla

- **Correo de heartbeat** (el aviso de "se paró"): la Mac está apagada, dormida o sin sesión. Préndela, entra y vuelve a prenderlo.
- ¿Un graduado dice que ya no le llegan mensajes? Revisa la Mac primero. Luego llama a ayuda técnica.
- ¿Salen mensajes raros? **Páralo** (Control + C). Llama a ayuda técnica.
- No toques el código. No compartas el archivo `.env`: tiene contraseñas.

## Apagarlo

- **Para una persona:** marca **Do Not Contact** en Airtable. (verify: el bot lee los cambios de Airtable cada día — viene después)
- **Para todos, ya:** páralo (Control + C). Déjalo apagado. Llama a ayuda técnica.
- **Si alguien escribe STOP / ALTO / BAJA:** el bot deja de escribirle solo. Nunca lo vuelvas a agregar.

## Reglas de privacidad

- **Nunca escribas notas de caso aquí.** Ni en monday, ni en `Bot· Check-ins`, ni en un mensaje.
- Nada de libertad condicional, temas legales, salud, vivienda o corte. En ninguna parte de este sistema.
- En monday solo sale el primer nombre y la tarea. Deja el tablero **privado**.
- ¿Necesitas saber más? Llámale al graduado. Apunta tus notas donde siempre, no aquí.
- No le escribas a mano desde el número del bot. Usa el teléfono del trabajo.
