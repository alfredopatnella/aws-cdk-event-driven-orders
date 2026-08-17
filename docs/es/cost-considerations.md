# Consideraciones de costos

🌐 Idioma: [English](../cost-considerations.md) | **Español**

Este proyecto usa exclusivamente servicios de pago por uso (Amazon API
Gateway, AWS Lambda, Amazon EventBridge, Amazon SQS, Amazon CloudWatch). No
hay cómputo con costo en reposo — nada se ejecuta cuando no se están
enviando pedidos. **Este documento no cita precios actuales**, ya que los
precios de AWS cambian con el tiempo y según la región; siempre consulta
las [páginas de precios de AWS](https://aws.amazon.com/pricing/) para
conocer las tarifas vigentes antes de estimar una carga de trabajo real.

## Por qué un pedido cuesta más que "una solicitud"

Un solo `POST /orders` se distribuye (fan-out) en varias operaciones
facturables:

```text
1 solicitud de API Gateway
1 invocación de la Lambda Productora de Pedidos
1 llamada PutEvents de EventBridge
4 evaluaciones de reglas de EventBridge (inventario, notificaciones, auditoría, alto valor)
  -> 2 entregas a destinos Lambda  (Inventario, Notificaciones)
  -> 1 entrega a destino SQS       (Auditoría — siempre coincide)
  -> 1 entrega a destino SQS, condicional (Alto valor — solo si total >= 100)
2 invocaciones de Lambdas consumidoras    (Inventario, Notificaciones)
1-2 mensajes SQS encolados        (Auditoría siempre; Alto valor solo si total >= 100)
Ingesta y almacenamiento de CloudWatch Logs para la salida de logs de 3 Lambdas
```

Este es el costo directo y visible del patrón de fan-out: una sola acción
del productor puede desencadenar varias operaciones facturables posteriores.
Esa es una contrapartida (tradeoff) intencional a cambio de los beneficios
arquitectónicos descritos en el README, no una ineficiencia oculta — pero
vale la pena entenderla al estimar el costo a escala, ya que no corresponde
1:1 con "solicitudes de API".

## Un escenario conceptual: 10,000 pedidos al mes

Usando los conteos de operaciones anteriores, 10,000 pedidos al mes se
traducen aproximadamente en:

| Recurso | Volumen mensual aproximado |
|---|---|
| Solicitudes de API Gateway | 10,000 |
| Invocaciones de la Lambda Productora de Pedidos | 10,000 |
| Llamadas `PutEvents` de EventBridge | 10,000 |
| Coincidencias de reglas de EventBridge (4 reglas × 10,000, menos los casos de alto valor que no coinciden) | ~30,000–40,000 |
| Invocaciones de la Lambda de Inventario | 10,000 |
| Invocaciones de la Lambda de Notificaciones | 10,000 |
| Mensajes SQS (Auditoría) | 10,000 |
| Mensajes SQS (Pedidos de alto valor, condicional) | depende de cuántos pedidos tengan total >= 100 |
| Entradas en CloudWatch Logs | proporcional a 3 Lambdas × 10,000 invocaciones, cada una generando varias líneas de log |

Los reintentos también cambian este panorama: cada fallo simulado (o real)
de un destino agrega hasta 2 intentos de entrega adicionales según la
política de reintentos configurada en
`lib/aws-cdk-event-driven-orders-stack.ts` (`maximumRetryAttempts: 2`)
antes de terminar en una DLQ de destino. Un consumidor que falla con
frecuencia en producción no es solo un problema de disponibilidad — es un
multiplicador de costo sobre las invocaciones de ese destino.

## Qué es barato agregar en esta arquitectura, y qué no

- Agregar otra regla/consumidor de EventBridge para `OrderCreated`
  (consulta la sección "Agregar un nuevo consumidor" del README) agrega
  una evaluación de regla más y una entrega a destino más por evento —
  **no** requiere cambiar ni volver a desplegar el productor, y no
  multiplica el costo propio del productor.
- Las alarmas de CloudWatch (3 en este stack) y la retención de logs (1
  semana, aplicada mediante `RetentionDays.ONE_WEEK` en el grupo de logs
  de cada Lambda) tienen un precio independiente del costo de invocación
  de Lambda y típicamente representan una fracción pequeña del gasto total
  para una carga de trabajo de este tamaño, pero no son gratuitas —
  consulta los precios vigentes de CloudWatch para las tarifas de alarmas
  e ingesta/almacenamiento de logs.
- Este proyecto no aprovisiona un EventBridge Archive (consulta
  docs/es/architecture.md y las consideraciones de producción del README)
  — habilitar el archivado/reproducción (archive/replay) de eventos
  agregaría su propio costo de almacenamiento, proporcional al volumen de
  eventos y al período de retención.

## Conclusión

Estima el costo a partir del volumen real de pedidos esperado y de los
precios vigentes de AWS, no a partir de este documento. El propósito aquí
es asegurarte de entender la *forma* del costo (un pedido -> muchas
operaciones facturables, varias de ellas independientes entre sí) antes de
multiplicar por un precio unitario.
