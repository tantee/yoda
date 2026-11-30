<#ftl output_format="plainText">
<#import "template.ftl" as layout>
<@layout.textLayout>
${msg("eventLoginErrorYoda", event.date, event.ipAddress)}

${msg("yodaNotYou")}
</@layout.textLayout>
