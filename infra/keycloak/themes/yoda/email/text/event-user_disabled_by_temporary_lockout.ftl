<#ftl output_format="plainText">
<#import "template.ftl" as layout>
<@layout.textLayout>
${msg("eventUserDisabledByTemporaryLockoutYoda", event.date)}

${msg("yodaNotYou")}
</@layout.textLayout>
