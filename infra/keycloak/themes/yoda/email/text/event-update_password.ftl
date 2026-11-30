<#ftl output_format="plainText">
<#import "template.ftl" as layout>
<@layout.textLayout>
${msg("eventUpdatePasswordYoda", event.date, event.ipAddress)}

${msg("yodaNotYou")}
</@layout.textLayout>
