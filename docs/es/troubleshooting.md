# Solución de problemas

🌐 Idioma: [English](../troubleshooting.md) | **Español**

Pasos prácticos de diagnóstico para los escenarios que probablemente
encuentres al explorar este proyecto. Los comandos asumen que ya
desplegaste el stack y tienes sus valores de salida (outputs)
(`npx cdk deploy` los imprime; también puedes volver a obtenerlos con
`aws cloudformation describe-stacks --stack-name AwsCdkEventDrivenOrdersStack`).

## La API devuelve 5xx

Revisa, en orden:

1. **Logs de la Lambda Productora** — `/aws/lambda/<stack-name>-order-producer`
   en CloudWatch Logs. Busca un stack trace o un mensaje "Failed to publish
   OrderCreated event".
2. **El resultado de `PutEvents`.** El productor devuelve `502` si
   `FailedEntryCount > 0` en la respuesta de `PutEvents` — esto normalmente
   significa un problema de permisos de AWS IAM o una entrada malformada, y
   quedará registrado en el log junto con las entradas fallidas.
3. **Permisos de AWS IAM.** Confirma que el rol del productor todavía
   tenga `events:PutEvents` sobre el ARN de `OrdersEventBus`
   (`eventBus.grantPutEventsTo` en el stack) — esto no debería cambiar a
   menos que el stack se haya editado manualmente.
4. **Entrada malformada.** Un `400` (no un `5xx`) significa que falló la
   validación — revisa el arreglo `errors` en el cuerpo de la respuesta;
   ese es el comportamiento esperado, no un error.

## El evento se publicó pero ningún consumidor se ejecuta

1. Confirma que el evento realmente llegó a `OrdersEventBus` — revisa los
   logs de la Lambda Productora en busca de "Published OrderCreated event"
   y anota el `eventBridgeEventId`.
2. Confirma que estás mirando el **bus personalizado**, no el bus
   predeterminado, en la consola — este proyecto nunca publica en el bus
   predeterminado.
3. Verifica que `Source` (`sample.orders`) y `DetailType` (`OrderCreated`)
   coincidan exactamente con lo que esperan las reglas — consulta
   `src/shared/events.ts` para las constantes y
   `lib/aws-cdk-event-driven-orders-stack.ts` para los patrones de las
   reglas.
4. Confirma que la(s) regla(s) estén en estado `ENABLED` (consola de
   EventBridge, o
   `aws events describe-rule --name <rule-name> --event-bus-name <bus-name>`).
5. Confirma que el permiso basado en recursos del destino todavía le
   permite a EventBridge invocarlo (`AWS::Lambda::Permission` para
   destinos Lambda, política de cola para destinos SQS) — estos los genera
   CDK automáticamente y no deberían necesitar cambios manuales.

## Un consumidor se ejecuta pero otro no

Las reglas y los destinos son completamente independientes — no hay
estado compartido entre la regla de Inventario y la regla de
Notificaciones. Si Inventario se ejecutó pero Notificaciones no (o
viceversa), el problema está limitado a la propia regla del consumidor
faltante:

1. Revisa el `eventPattern` de esa regla específica — ¿modificaste las
   constantes de `src/shared/events.ts` sin volver a desplegar?
2. Revisa los propios logs y métricas de error de esa Lambda — un evento
   puede coincidir con la regla y aun así fallar en la invocación del
   destino.
3. Revisa la DLQ de destino de esa Lambda por si algo quedó esperando ahí
   (ver más abajo).

## El evento de Inventario (o Notificaciones) sigue reintentándose

1. Revisa los propios logs del consumidor en busca de "Simulated ...
   processing failure" — ¿la solicitud incluía
   `"simulateFailure": "inventory"` (o `"notification"`)?
2. Revisa la métrica `Errors` de la Lambda en CloudWatch — ¿es un error
   real, no la ruta de demostración de fallo simulado?
3. Revisa la configuración de reintentos del destino en el stack
   (`maximumRetryAttempts: 2`, `maximumEventAge: 30 minutos` según está
   configurado en `lib/aws-cdk-event-driven-orders-stack.ts`) — después de
   2 reintentos, o una vez que el evento supera los 30 minutos de
   antigüedad, EventBridge deja de reintentar y (si hay una DLQ
   configurada) envía el evento allí en su lugar.
4. Revisa la DLQ de ese destino (ver más abajo) — es probable que el
   evento ya haya llegado ahí para cuando estés leyendo esto.

## El evento aparece en una DLQ de destino

Esto significa que EventBridge agotó sus intentos de entrega configurados
hacia ese destino específico (`InventoryTargetDlq` o
`NotificationTargetDlq` en este proyecto — consulta docs/es/architecture.md
para entender por qué este es un mecanismo distinto al de una DLQ de
consumidor de SQS). Para investigar:

1. Lee el cuerpo del mensaje de la DLQ — es el evento completo original de
   EventBridge, incluyendo `detail`, así que puedes ver exactamente qué se
   estaba entregando.
2. Revisa los CloudWatch Logs del consumidor correspondiente en busca del
   error que causó cada intento fallido.
3. Revisa los permisos de AWS IAM/recursos para ese destino específico —
   un problema de permisos hace que cada invocación falle, lo cual agota
   los reintentos rápidamente.
4. Verifica si se estableció `simulateFailure` — si es así, este es el
   comportamiento esperado de la demostración, no un error.

```bash
aws sqs receive-message --queue-url <InventoryDlqUrl-from-outputs> --max-number-of-messages 10
```

## La cola de Auditoría permanece vacía

1. Confirma que la regla `order-created-to-audit` existe y está habilitada.
2. Confirma que su `eventPattern` es `{"source": ["sample.orders"],
   "detail-type": ["OrderCreated"]}` — idéntico a las reglas de
   Inventario/Notificaciones, ya que Auditoría recibe cada evento
   `OrderCreated`.
3. Confirma que la política de la cola SQS todavía le otorga a EventBridge
   permiso para enviar a la cola (CDK genera esto automáticamente como
   parte de configurar un destino `SqsQueue` — busca un recurso
   `AWS::SQS::QueuePolicy`).
4. Confirma que estás revisando el bus correcto (`OrdersEventBus`, no el
   bus predeterminado) y la cola correcta (la URL de la cola de auditoría
   está en el valor de salida `AuditQueueUrl` del stack).

```bash
aws sqs receive-message --queue-url <AuditQueueUrl-from-outputs> --max-number-of-messages 10
```

## Un filtro de EventBridge no coincide como esperabas

Compara, campo por campo, lo que enviaste contra lo que exige la regla:

| Campo | Dónde revisarlo | Valor base de este proyecto |
|---|---|---|
| `source` | Entrada `PutEventsCommand` del productor | `sample.orders` |
| `detail-type` | Entrada `PutEventsCommand` del productor | `OrderCreated` |
| `detail.total` (solo regla de alto valor) | El total calculado del pedido | debe ser `>= 100` |

La consola de EventBridge incluye una función de "evento de muestra" /
prueba de patrones en cada regla que te permite pegar un evento candidato
y ver si coincidiría — útil para depurar la sintaxis de los patrones (por
ejemplo, los filtros numéricos, que usan la forma de arreglo de
condiciones `{"numeric": [">=", 100]}`, no una comparación simple) sin
tener que enviar tráfico real.
